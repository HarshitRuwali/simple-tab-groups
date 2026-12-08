"""End-to-end check of the Chromium build of STG: groups, switching, hiding, moving, backup and a browser restart.

python3 -I e2e.py --browser <chrome binary> --extension <addon/dist-chrome> --work <scratch dir>
                 --expect-mode native|stash-window [--shots <dir>] [--switch <flag>]... [--load-via-pipe]
                 [--seed-session <session.json>] [--app-mode] [--debug]

Runs under a display (xvfb-run) and needs xdotool and ImageMagick's import for the screen captures. Drives the add-on
the way its pages do, with runtime.sendMessage from its own popup page opened in a popup window, and reads the truth
from chrome.* in the service worker. Prints CHECK lines and a SUMMARY, and exits non-zero when a check fails.

--expect-mode    native: the browser has tabs.hide (Ardia); stash-window: it has not (stock Chrome)
--load-via-pipe  a branded Chrome ignores --load-extension: load the build with Extensions.loadUnpacked
--seed-session   an Ardia session.json put into every data dir (the Ardia app skips its onboarding with it)
--app-mode       the Ardia app shows only the tabs it owns: groups of the pages the browser opens at start
--debug          the debug log of the add-on goes to the browser log (with --switch=--enable-logging=stderr)
"""

import argparse
import base64
import http.server
import json
import os
import re
import pathlib
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.request

RESULTS = []
PAGE_NAMES = ["alpha-1", "alpha-2", "beta-1", "beta-2", "gamma-1", "delta-1", "moved-1"]


class Socket:
    def __init__(self, url):
        rest = url[len("ws://"):]
        host_port, _, path = rest.partition("/")
        host, _, port = host_port.partition(":")
        self.sock = socket.create_connection((host, int(port)), timeout=60)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET /{path} HTTP/1.1\r\nHost: {host_port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        head = b""
        while b"\r\n\r\n" not in head:
            head += self.sock.recv(4096)
        if b" 101 " not in head.split(b"\r\n", 1)[0]:
            raise RuntimeError(head[:200])
        self.buffer = head.split(b"\r\n\r\n", 1)[1]
        self.next_id = 0

    def read(self, count):
        while len(self.buffer) < count:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("socket closed")
            self.buffer += chunk
        out, self.buffer = self.buffer[:count], self.buffer[count:]
        return out

    def send(self, text):
        data = text.encode()
        mask = os.urandom(4)
        head = bytes([0x81])
        if len(data) < 126:
            head += bytes([0x80 | len(data)])
        elif len(data) < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", len(data))
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", len(data))
        self.sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def receive(self):
        message = b""
        while True:
            first, second = self.read(2)
            length = second & 0x7F
            if length == 126:
                length = struct.unpack(">H", self.read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self.read(8))[0]
            payload = self.read(length)
            if first & 0x0F in (0, 1, 2):
                message += payload
            if first & 0x80 and first & 0x0F in (0, 1, 2):
                return message.decode()

    def call(self, method, params=None, session=None):
        self.next_id += 1
        message = {"id": self.next_id, "method": method, "params": params or {}}
        if session:
            message["sessionId"] = session
        self.send(json.dumps(message))
        while True:
            reply = json.loads(self.receive())
            if reply.get("id") == self.next_id:
                return reply


def record(name, ok, evidence):
    RESULTS.append({"check": name, "ok": bool(ok), "evidence": evidence})
    print(f"CHECK {'PASS' if ok else 'FAIL'} {name}: {json.dumps(evidence)[:600]}", flush=True)


def serve_pages(root):
    root.mkdir(parents=True, exist_ok=True)
    for name in PAGE_NAMES:
        color = {"alpha": "#d33", "beta": "#36c", "gamma": "#2a2", "delta": "#a3a", "moved": "#c80"}[name.split("-")[0]]
        (root / f"{name}.html").write_text(
            f"<title>{name}</title><body style='background:{color};color:#fff;font:64px sans-serif'><h1>{name}</h1>")

    handler = lambda *a, **k: http.server.SimpleHTTPRequestHandler(*a, directory=str(root), **k)
    http.server.SimpleHTTPRequestHandler.log_message = lambda *a: None
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"


class Browser:
    def __init__(self, args, profile, downloads, log_name, restore):
        self.args = args
        self.port = args.port
        command = [args.browser, "--no-sandbox", f"--user-data-dir={profile}", "--no-first-run", "--no-default-browser-check",
                   "--password-store=basic", f"--remote-debugging-port={self.port}", "--remote-debugging-address=127.0.0.1",
                   "--window-size=1280,860", *args.switch]
        # a branded Chrome ignores --load-extension: the extension goes through the debugging pipe instead
        pipe = None
        if args.load_via_pipe:
            command += ["--remote-debugging-pipe", "--enable-unsafe-extension-debugging"]
            commands_read, commands_write = os.pipe()
            replies_read, replies_write = os.pipe()
            pipe = (commands_read, replies_write)
            self.pipe_write, self.pipe_read = commands_write, replies_read
        else:
            command += [f"--load-extension={args.extension}", "--disable-features=DisableLoadExtensionCommandLineSwitch"]
        if restore:
            command.append("--restore-last-session")
        else:
            command += getattr(args, "start_urls", None) or ["about:blank"]
        env = dict(os.environ, ARDIA_DATA_DIR=str(profile.parent), XDG_RUNTIME_DIR=str(profile.parent),
                   ARDIA_REMOTE_DEBUGGING_PORT=str(self.port), HOME=str(profile.parent / "home"))
        (profile.parent / "home").mkdir(exist_ok=True)
        self.log_path = args.work / log_name
        self.log = open(self.log_path, "w")
        print("launch:", " ".join(command), flush=True)
        def attach_pipe():
            os.dup2(pipe[0], 3)
            os.dup2(pipe[1], 4)

        self.process = subprocess.Popen(command, env=env, stdout=self.log, stderr=subprocess.STDOUT,
                                        close_fds=not pipe, preexec_fn=attach_pipe if pipe else None)
        version = None
        for _ in range(90):
            time.sleep(1)
            if self.process.poll() is not None:
                break
            try:
                version = json.load(urllib.request.urlopen(f"http://127.0.0.1:{self.port}/json/version", timeout=2))
                break
            except OSError:
                continue
        if not version:
            raise RuntimeError(f"no CDP endpoint; exit {self.process.poll()}\n{self.log_path.read_text()[-3000:]}")
        print("Browser:", version.get("Browser"), flush=True)
        self.cdp = Socket(version["webSocketDebuggerUrl"])
        self.sessions = {}
        if pipe:
            loaded = self.pipe_call("Extensions.loadUnpacked", {"path": args.extension})
            print("loaded through the pipe:", json.dumps(loaded)[:200], flush=True)

    def pipe_call(self, method, params):
        os.write(self.pipe_write, json.dumps({"id": 1, "method": method, "params": params}).encode() + b"\0")
        reply = b""
        while True:
            reply += os.read(self.pipe_read, 65536)
            for message in reply.split(b"\0")[:-1]:
                parsed = json.loads(message)
                if parsed.get("id") == 1:
                    return parsed

    def targets(self):
        return self.cdp.call("Target.getTargets")["result"]["targetInfos"]

    def attach(self, predicate, tries=120):
        for _ in range(tries):
            found = [t for t in self.targets() if predicate(t)]
            if found:
                target = found[0]
                session = self.sessions.get(target["targetId"])
                if not session:
                    session = self.cdp.call("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})["result"]["sessionId"]
                    self.sessions[target["targetId"]] = session
                return session, target
            time.sleep(0.5)
        raise RuntimeError("target not found")

    def ev(self, session, label, expression, quiet=False):
        reply = self.cdp.call("Runtime.evaluate", {"expression": expression, "awaitPromise": True, "returnByValue": True}, session)
        result = reply.get("result", {})
        if "exceptionDetails" in result:
            details = result["exceptionDetails"]
            value = {"error": details.get("exception", {}).get("description", details.get("text"))}
        elif "result" in result:
            value = result["result"].get("value")
        else:
            value = {"cdp": reply.get("error", reply)}
        if not quiet:
            print(f"{label}: {json.dumps(value)[:800]}", flush=True)
        return value

    def stop(self):
        alive = self.process.poll() is None
        if alive:
            self.process.send_signal(signal.SIGTERM)
            try:
                self.process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
        self.log.close()
        text = self.log_path.read_text(errors="replace")
        bad = [line for line in text.splitlines() if any(k in line for k in ("FATAL", "Check failed", "Received signal", "SIGSEGV"))]
        return alive, bad


def shoot_screen(args, name, raise_title=None):
    if not args.shots:
        return
    # without a window manager a minimized window stays on top: the window of the shown group is raised first
    if raise_title:
        subprocess.run(["xdotool", "search", "--name", f"^{raise_title}", "windowraise"], capture_output=True, timeout=10)
        time.sleep(0.5)
    target = args.shots / f"{name}.png"
    done = subprocess.run(["import", "-window", "root", str(target)], capture_output=True, text=True, timeout=30)
    print(f"screenshot {name}: {target if done.returncode == 0 else done.stderr.strip()}", flush=True)


def shoot_page(browser, session, args, name):
    if not args.shots:
        return
    reply = browser.cdp.call("Page.captureScreenshot", {"format": "png"}, session)
    data = reply.get("result", {}).get("data")
    if data:
        target = args.shots / f"{name}.png"
        target.write_bytes(base64.b64decode(data))
        print(f"screenshot {name}: {target}", flush=True)
    else:
        print(f"screenshot {name} failed: {reply}", flush=True)


class Stg:
    def __init__(self, browser):
        self.b = browser
        self.sw, target = browser.attach(self.is_worker)
        self.id = target["url"].split("/")[2]
        self.page = None

    # the worker of this add-on, not of another extension with a background.js (a component extension of Chrome)
    def is_worker(self, target):
        if target["type"] != "service_worker" or not target["url"].startswith("chrome-extension://") or not target["url"].endswith("/background.js"):
            return False
        session = self.b.sessions.get(target["targetId"])
        if not session:
            session = self.b.cdp.call("Target.attachToTarget", {"targetId": target["targetId"], "flatten": True})["result"]["sessionId"]
            self.b.sessions[target["targetId"]] = session
        return self.b.ev(session, "name", "chrome.runtime.getManifest().short_name", quiet=True) == "STG"

    def ev(self, label, expression, quiet=False):
        return self.b.ev(self.sw, label, expression, quiet)

    def errors(self):
        return self.ev("errors saved by the add-on", "JSON.parse(localStorage['Logger/errors'] ?? '[]')"
                       ".map(e => e.prefix + ' ' + JSON.stringify(e.args).slice(0, 300))")

    def wait_inited(self, tries=120):
        for _ in range(tries):
            inited = self.ev("inited", "Object.entries(localStorage).find(([k]) => k.endsWith('/inited'))?.[1] ?? null", quiet=True)
            if inited == "true":
                return True
            time.sleep(0.5)
        self.ev("inited (timeout)", "Object.keys(localStorage)")
        return False

    def open_control_page(self):
        url = f"chrome-extension://{self.id}/popup/popup.html"
        self.ev("open popup page in a popup window",
                f"chrome.windows.create({{url: '{url}', type: 'popup', width: 440, height: 640, left: 820, top: 40, focused: false}}).then(w => w.id)")
        self.page, _ = self.b.attach(lambda t: t["type"] == "page" and t["url"].startswith(url))
        for _ in range(60):
            if self.b.ev(self.page, "popup ready", "document.querySelector('#loading') === null || getComputedStyle(document.querySelector('#loading')).display === 'none'", quiet=True):
                break
            time.sleep(0.5)

    def act(self, label, payload):
        if "args" in payload:
            payload = {**payload, "breadcrumbs": {"name": "Error", "message": label, "stack": ""}}
        return self.b.ev(self.page, label, f"browser.runtime.sendMessage({json.dumps(payload)})")

    def groups(self):
        loaded = self.b.ev(self.page, "groups with tabs", "browser.runtime.sendMessage({action: 'Groups.load', args: [null, true], breadcrumbs: {name: 'Error', message: 'groups', stack: ''}})"
                           ".then(r => r.groups.map(g => ({id: g.id, title: g.title, tabs: g.tabs.map(t => ({title: t.title, url: t.url}))})))")
        return loaded if isinstance(loaded, list) else []

    def strip(self, window_id):
        expression = f"""(async () => {{
            const name = t => (t.url || t.pendingUrl || '').match(/\\/([a-z]+-\\d)\\.html$/)?.[1] ?? null;
            const raw = await chrome.tabs.query({{}});
            const view = await browser.tabs.query({{windowId: {window_id}}});
            return {{
                visible: view.filter(t => !t.hidden).map(name).filter(Boolean),
                hidden: view.filter(t => t.hidden).map(name).filter(Boolean).sort(),
                nativeHidden: raw.filter(t => t.hidden === true).map(name).filter(Boolean).sort(),
                realWindowOfHidden: [...new Set(view.filter(t => t.hidden).map(t => raw.find(r => r.id === t.id)?.windowId))],
                realTabsInWindow: raw.filter(t => t.windowId === {window_id}).map(name).filter(Boolean),
                active: raw.filter(t => t.active).map(t => name(t) ?? t.url),
            }};
        }})()"""
        return self.ev(f"strip of window {window_id}", expression)

    def stored_values(self, label):
        return self.ev(label, "chrome.storage.local.get('chromeShim:sessionValues').then(r => Object.values(r['chromeShim:sessionValues']?.tabs ?? {})"
                       ".map(t => [t.url.split('/').pop(), t.values.groupId?.slice(0, 4) ?? null]))")


def clean_title(title):
    return re.sub(r"^@\d+:#\w+ ", "", title or "")


def page_name(tab):
    match = re.search(r"/([a-z]+-\d)\.html$", tab.get("url") or "")
    return match.group(1) if match else None


# the test pages of a group, by their urls: the browser's own tabs (a new tab, the welcome page) are left out
def titles_of(groups, title):
    group = next((g for g in groups or [] if clean_title(g.get("title")) == title), None)
    return sorted(filter(None, map(page_name, group.get("tabs", [])))) if group else None


def worker_inited(browser, args):
    browser.sessions.clear()
    workers = [t for t in browser.targets() if t["type"] == "service_worker" and t["url"].endswith(f"{args.extension_id}/background.js")]
    if not workers:
        return None, False
    stg = Stg(browser)
    inited = stg.ev("inited", "typeof localStorage === 'object' && Object.entries(localStorage).find(([k]) => k.endsWith('/inited'))?.[1] === 'true'", quiet=True) is True
    if not inited:
        browser.cdp.call("Target.detachFromTarget", {"sessionId": stg.sw})
    return stg, inited


# the worker after the reload of a restore has to work by itself: a worker evaluated against the unloaded add-on never
# gets its APIs ("No SW") and lives 30 s (docs/DESIGN-CHROME.md §6), so it is looked for well inside that time
def wait_reloaded_worker(browser, args, waited, deadline=10):
    start = time.time()
    while time.time() - start < deadline:
        stg, inited = worker_inited(browser, args)
        if inited:
            record("the add-on runs again by itself after the restore reloaded it", True, {"seconds": round(time.time() - start + waited, 1)})
            return stg
        time.sleep(1)
    record("the add-on runs again by itself after the restore reloaded it", False, {"seconds": round(time.time() - start + waited, 1)})
    return recover_worker(browser, args)


# the rest of the run still needs a working add-on: a page of it wakes the next worker once the broken one has stopped
def recover_worker(browser, args, deadline=150):
    start = time.time()
    stg = None
    while time.time() - start < deadline:
        stg, inited = worker_inited(browser, args)
        if inited:
            return stg
        if stg is None:
            browser.cdp.call("Target.createTarget", {"url": f"chrome-extension://{args.extension_id}/popup/popup.html", "newWindow": True})
        time.sleep(5)
    return stg or Stg(browser)


def enable_debug(browser, stg):
    stg.ev("turn the debug log on and reload", "localStorage['Background/debugMode'] = JSON.stringify('manual'); setTimeout(() => browser.runtime.reload(), 300); 'reloading'")
    time.sleep(5)
    browser.sessions.clear()
    stg = Stg(browser)
    stg.wait_inited()
    return stg


def wait_until(check, tries=40, delay=0.5):
    value = None
    for _ in range(tries):
        value = check()
        if value:
            return value
        time.sleep(delay)
    return value


def phase_build_groups(args, base, profile, downloads):
    browser = Browser(args, profile, downloads, "browser-1.log", restore=False)
    try:
        stg = Stg(browser)
        record("the service worker starts and the add-on finishes init", stg.wait_inited(), stg.id)
        if args.debug:
            stg = enable_debug(browser, stg)
        mode = stg.ev("hide mode", "typeof chrome.tabs.hide === 'function' ? 'native' : 'stash-window'")
        record(f"the hide mode is {args.expect_mode}", mode == args.expect_mode, mode)
        window_id = stg.ev("main window", "chrome.windows.getAll({windowTypes: ['normal']}).then(w => w[0].id)")
        stg.ev("first tab to alpha-1", f"chrome.tabs.query({{windowId: {window_id}}}).then(t => chrome.tabs.update(t[0].id, {{url: '{base}/alpha-1.html'}})).then(t => t.id)")
        time.sleep(1.5)
        stg.open_control_page()

        first_tabs = stg.ev("tabs of the window", f"chrome.tabs.query({{windowId: {window_id}}}).then(t => t.map(x => x.id))")
        alpha = stg.act("create group Alpha with the open tab", {"action": "add-new-group", "title": "Alpha", "windowId": window_id, "tabIds": first_tabs})
        stg.ev("open alpha-2", f"chrome.tabs.create({{windowId: {window_id}, url: '{base}/alpha-2.html', active: false}}).then(t => t.id)")
        time.sleep(2)
        beta = stg.act("create group Beta (it becomes the window's group)", {"action": "add-new-group", "title": "Beta", "windowId": window_id})
        time.sleep(1)
        for name in ("beta-1", "beta-2"):
            stg.ev(f"open {name}", f"chrome.tabs.create({{windowId: {window_id}, url: '{base}/{name}.html'}}).then(t => t.id)")
        time.sleep(2)
        gamma = stg.act("create group Gamma", {"action": "add-new-group", "title": "Gamma", "windowId": window_id})
        time.sleep(1)
        stg.ev("open gamma-1", f"chrome.tabs.create({{windowId: {window_id}, url: '{base}/gamma-1.html'}}).then(t => t.id)")
        time.sleep(3)
        record("three groups created", all(r and r.get("ok") for r in (alpha, beta, gamma)), [alpha, beta, gamma])
        ids = {name: r["group"]["id"] for name, r in zip(("Alpha", "Beta", "Gamma"), (alpha, beta, gamma)) if r and r.get("ok")}

        groups = stg.groups()
        record("each group holds its tabs", titles_of(groups, "Alpha") == ["alpha-1", "alpha-2"]
               and titles_of(groups, "Beta") == ["beta-1", "beta-2"] and titles_of(groups, "Gamma") == ["gamma-1"],
               {clean_title(g["title"]): titles_of(groups, clean_title(g["title"])) for g in groups or []})

        strip = stg.strip(window_id)
        hidden_ok = {"alpha-1", "alpha-2", "beta-1", "beta-2"} <= set(strip["hidden"]) and "gamma-1" in strip["visible"]
        record("with Gamma shown, the tabs of Alpha and Beta are hidden and Gamma's are visible", hidden_ok, strip)
        if args.expect_mode == "native":
            record("tabs.query reports hidden: true natively for the other groups' tabs",
                   {"alpha-1", "alpha-2", "beta-1", "beta-2"} <= set(strip["nativeHidden"]), strip["nativeHidden"])
        else:
            record("the hidden tabs live out of the window, in its stash window",
                   not {"alpha-1", "alpha-2", "beta-1", "beta-2"} & set(strip["realTabsInWindow"])
                   and window_id not in strip["realWindowOfHidden"], strip)
        shoot_screen(args, f"{args.label}-1-gamma-shown", "gamma-")
        browser.cdp.call("Page.reload", {}, stg.page)
        time.sleep(3)
        stg.page, _ = browser.attach(lambda t: t["type"] == "page" and "/popup/popup.html" in t["url"])
        shoot_page(browser, stg.page, args, f"{args.label}-popup-gamma")

        switched = stg.act("switch to Alpha", {"action": "load-custom-group", "groupId": ids.get("Alpha"), "windowId": window_id})
        time.sleep(2)
        strip = stg.strip(window_id)
        record("switching to Alpha shows its tabs and hides the others",
               bool(switched and switched.get("ok")) and set(strip["visible"]) >= {"alpha-1", "alpha-2"}
               and {"beta-1", "beta-2", "gamma-1"} <= set(strip["hidden"]) and not {"beta-1", "beta-2", "gamma-1"} & set(strip["visible"]),
               {"answer": switched, "strip": strip})
        shoot_screen(args, f"{args.label}-2-alpha-shown", "alpha-")
        browser.cdp.call("Page.reload", {}, stg.page)
        time.sleep(3)
        stg.page, _ = browser.attach(lambda t: t["type"] == "page" and "/popup/popup.html" in t["url"])
        shoot_page(browser, stg.page, args, f"{args.label}-popup-alpha")

        moved_id = stg.ev("open moved-1 in Alpha", f"chrome.tabs.create({{windowId: {window_id}, url: '{base}/moved-1.html', active: false}}).then(t => t.id)")
        time.sleep(2)
        moved = stg.act("move moved-1 to Beta", {"action": "Tabs.move", "args": [[moved_id], ids.get("Beta")]})
        time.sleep(2)
        groups = stg.groups()
        strip = stg.strip(window_id)
        record("a tab moved to an unloaded group joins it and is hidden",
               "moved-1" in (titles_of(groups, "Beta") or []) and "moved-1" not in (titles_of(groups, "Alpha") or [])
               and "moved-1" in strip["hidden"], {"answer": moved, "beta": titles_of(groups, "Beta"), "strip": strip})

        renamed = stg.act("rename Gamma to Gamma 2", {"action": "Groups.update", "args": [ids.get("Gamma"), {"title": "Gamma 2"}]})
        delta = stg.act("create group Delta without switching", {"action": "Groups.add", "args": [None, [], "Delta"]})
        delta_id = (delta or {}).get("id")
        removed = stg.act("delete Delta", {"action": "Groups.remove", "args": [[delta_id]]}) if delta_id else None
        groups = stg.groups()
        record("rename and delete", sorted(clean_title(g["title"]) for g in groups or []) == ["Alpha", "Beta", "Gamma 2"],
               {"renamed": renamed, "delta": delta_id, "removed": removed, "titles": [clean_title(g["title"]) for g in groups or []]})

        # the export asks where to save: the driver answers the dialog with Enter
        stg.b.ev(stg.page, "export a backup", "browser.runtime.sendMessage({action: 'create-backup'}).then(r => self.backupAnswer = r); 'asked'")
        file_path = None
        for attempt in range(20):
            time.sleep(1.5)
            if attempt == 1:
                shoot_screen(args, f"{args.label}-save-dialog")
            file_path = stg.ev("downloaded backup", "chrome.downloads.search({}).then(d => d.filter(x => x.state === 'complete').map(x => x.filename).find(f => f.endsWith('.json')) ?? null)", quiet=True)
            if file_path:
                break
            subprocess.run(["xdotool", "key", "Return"], capture_output=True, timeout=10)
        backup = stg.b.ev(stg.page, "export answer", "self.backupAnswer ?? null")
        exported = None
        if file_path and os.path.exists(file_path):
            exported = json.loads(pathlib.Path(file_path).read_text())
            shutil.copy(file_path, args.work / "backup.json")
        record("export writes a backup file with the groups and their tabs",
               bool(backup and backup.get("ok")) and exported is not None
               and sorted(clean_title(g["title"]) for g in exported["groups"]) == ["Alpha", "Beta", "Gamma 2"]
               and sum(len(g["tabs"]) for g in exported["groups"]) >= 6,
               {"answer": backup, "file": file_path, "groups": [(clean_title(g["title"]), len(g["tabs"])) for g in (exported or {}).get("groups", [])]})

        errors = stg.errors()
        record("first run: the add-on saved no error", errors == [], errors)
        stg.stored_values("session values before the restart")
        stg.ev("close the control page", f"chrome.windows.getAll({{windowTypes: ['popup']}}).then(w => Promise.all(w.map(x => chrome.windows.remove(x.id)))).then(() => 'closed')")
        before = {clean_title(g["title"]): titles_of(groups, clean_title(g["title"])) for g in groups or []}
        time.sleep(3)
        return before, window_id
    finally:
        alive, bad = browser.stop()
        record("first run: the browser lived to the end without a crash line in its log", alive and not bad, bad[:5])


def phase_restart(args, profile, downloads, before):
    browser = Browser(args, profile, downloads, "browser-2.log", restore=True)
    try:
        stg = Stg(browser)
        record("after a browser restart the add-on starts again", stg.wait_inited(), stg.id)
        time.sleep(3)
        stg.stored_values("session values after the restart")
        window_id = stg.ev("main window after restart", "browser.windows.getAll({windowTypes: ['normal']}).then(w => w.map(x => x.id))")
        stg.open_control_page()
        groups = stg.groups()
        after = {clean_title(g["title"]): titles_of(groups, clean_title(g["title"])) for g in groups or []}
        record("after a restart every group keeps its tabs", after == before, {"before": before, "after": after})
        loaded = stg.ev("group of the window", f"browser.sessions.getWindowValue({window_id[0]}, 'groupId')") if window_id else None
        alpha_id = next((g["id"] for g in groups or [] if clean_title(g["title"]) == "Alpha"), None)
        strip = stg.strip(window_id[0]) if window_id else {}
        record("after a restart the window shows Alpha and the other groups stay hidden",
               loaded == alpha_id and set(strip.get("visible", [])) >= {"alpha-1", "alpha-2"}
               and {"beta-1", "beta-2", "gamma-1", "moved-1"} <= set(strip.get("hidden", [])),
               {"windowGroup": loaded, "alpha": alpha_id, "strip": strip})
        shoot_screen(args, f"{args.label}-3-after-restart", "alpha-")
        switched = stg.act("switch to Beta after restart", {"action": "load-custom-group", "groupId": next((g["id"] for g in groups if clean_title(g["title"]) == "Beta"), None), "windowId": window_id[0]})
        time.sleep(2)
        strip = stg.strip(window_id[0])
        record("switching after a restart works", bool(switched and switched.get("ok"))
               and {"beta-1", "beta-2", "moved-1"} <= set(strip["visible"]) and {"alpha-1", "alpha-2", "gamma-1"} <= set(strip["hidden"]), strip)
        shoot_screen(args, f"{args.label}-4-beta-after-restart", "beta-")
        errors = stg.errors()
        record("second run: the add-on saved no error", errors == [], errors)
    finally:
        alive, bad = browser.stop()
        record("second run: no crash line in the log", alive and not bad, bad[:5])


def phase_import(args, profile, downloads):
    backup = json.loads((args.work / "backup.json").read_text())
    browser = Browser(args, profile, downloads, "browser-3.log", restore=False)
    try:
        stg = Stg(browser)
        record("a fresh profile starts", stg.wait_inited(), stg.id)
        args.extension_id = stg.id
        stg.ev("trace the session values", "chrome.storage.local.set({'chromeShim:trace': true}).then(() => 'on')")
        if args.debug:
            stg.ev("debug log of the add-on through the restore", "chrome.storage.local.set({'chromeShim:debugAddon': true}).then(() => 'on')")
        if args.debug:
            stg = enable_debug(browser, stg)
        stg.open_control_page()
        stg.b.ev(stg.page, "import the backup", f"browser.runtime.sendMessage({{action: 'BG.restoreBackup', args: [{json.dumps(backup)}, true], breadcrumbs: {{name: 'Error', message: 'import', stack: ''}}}}).catch(e => String(e)); 'sent'")
        # the add-on reloads itself after a restore; nothing is attached to the worker meanwhile
        for target, session in browser.sessions.items():
            browser.cdp.call("Target.detachFromTarget", {"sessionId": session})
        browser.sessions.clear()
        time.sleep(15)
        stg = wait_reloaded_worker(browser, args, waited=15)
        stg.open_control_page()
        groups = wait_until(lambda: [g for g in stg.groups() if g["tabs"]] and stg.groups(), tries=30, delay=1) or []
        stg.stored_values("session values after the import")
        window_ids = stg.ev("windows after the import", "browser.windows.getAll({windowTypes: ['normal']}).then(w => w.map(x => x.id))")
        for window_id in window_ids or []:
            stg.strip(window_id)
        titles = {clean_title(g["title"]): titles_of(groups, clean_title(g["title"])) for g in groups or []}
        record("import restores the groups and their tabs in a fresh profile",
               sorted(titles) == ["Alpha", "Beta", "Gamma 2"] and sum(len(v or []) for v in titles.values()) >= 6, titles)
        shoot_page(browser, stg.page, args, f"{args.label}-popup-after-import")
    finally:
        alive, bad = browser.stop()
        record("third run: no crash line in the log", alive and not bad, bad[:5])


def control_rows(socket_path):
    """The tabs of the Ardia app as its control socket lists them: [title, hidden]."""
    client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    client.settimeout(10)
    try:
        client.connect(str(socket_path))
        client.sendall((json.dumps({"id": 7, "method": "tabs.list", "params": {}}) + "\n").encode())
        data = b""
        deadline = time.time() + 10
        while time.time() < deadline:
            data += client.recv(65536)
            for line in data.split(b"\n"):
                try:
                    reply = json.loads(line)
                except ValueError:
                    continue
                if reply.get("id") == 7:
                    return [[row.get("title") or row.get("url"), row.get("hidden")] for row in reply.get("result", [])]
    except OSError as problem:
        return f"control socket: {problem}"
    finally:
        client.close()


# the Ardia app shows only the tabs it owns: the pages are opened by the browser at start, and the groups are made of them
def phase_app(args, base, profile, downloads):
    args.start_urls = [f"{base}/{name}.html" for name in ("alpha-1", "alpha-2", "beta-1", "beta-2", "gamma-1")]
    browser = Browser(args, profile, downloads, "browser-app.log", restore=False)
    sock = profile.parent / "ArdiaControl.sock"
    try:
        stg = Stg(browser)
        record("app: the add-on finishes init", stg.wait_inited(), stg.id)
        record("app: the hide mode is native", stg.ev("hide mode", "typeof chrome.tabs.hide") == "function", None)
        tabs = wait_until(lambda: (lambda found: found if len(found) >= 5 else None)(
            stg.ev("tabs", "chrome.tabs.query({}).then(t => t.map(x => [x.url.split('/').pop().replace('.html', ''), x.id, x.windowId]))", quiet=True)), tries=60)
        ids = {name: tab_id for name, tab_id, _ in tabs}
        window_id = tabs[0][2]
        print("app tabs:", tabs, flush=True)
        stg.open_control_page()
        groups = {}
        for title, names in (("Alpha", ["alpha-1", "alpha-2"]), ("Beta", ["beta-1", "beta-2"]), ("Gamma", ["gamma-1"])):
            answer = stg.act(f"create group {title}", {"action": "add-new-group", "title": title, "windowId": window_id, "tabIds": [ids[n] for n in names]})
            groups[title] = (answer or {}).get("group", {}).get("id")
            time.sleep(2)
        strip = stg.strip(window_id)
        rows = control_rows(sock)
        print("app control rows:", rows, flush=True)
        record("app: with Gamma shown the tabs of Alpha and Beta are hidden, in the extension API and in the app",
               {"alpha-1", "alpha-2", "beta-1", "beta-2"} <= set(strip["nativeHidden"]) and "gamma-1" in strip["visible"]
               and isinstance(rows, list) and all(hidden for title, hidden in rows if title and title[:4] in ("alph", "beta")),
               {"strip": strip, "control": rows})
        shoot_screen(args, f"{args.label}-app-1-gamma-shown")
        stg.act("switch to Alpha", {"action": "load-custom-group", "groupId": groups["Alpha"], "windowId": window_id})
        time.sleep(2)
        strip = stg.strip(window_id)
        rows = control_rows(sock)
        stg.ev("app: hide gamma-1 again, ten times a second for 3 s", f"""(async () => {{
            const log = [];
            for (let i = 0; i < 30; i++) {{
                const tab = await chrome.tabs.get({ids['gamma-1']});
                if (tab.hidden) break;
                const r = await chrome.tabs.hide([{ids['gamma-1']}]);
                log.push([i, tab.active, r.length]);
                await new Promise(res => setTimeout(res, 100));
            }}
            return log.slice(-3).concat([log.length]);
        }})()""")
        record("app: switching to Alpha shows its tabs and hides the others",
               {"beta-1", "beta-2", "gamma-1"} <= set(strip["nativeHidden"]) and {"alpha-1", "alpha-2"} <= set(strip["visible"]),
               {"strip": strip, "control": rows})
        shoot_screen(args, f"{args.label}-app-2-alpha-shown")
        errors = stg.errors()
        record("app: the add-on saved no error", errors == [], errors)
    finally:
        alive, bad = browser.stop()
        record("app: no crash line in the log", alive and not bad, bad[:5])


def seed_profile(profile, downloads, seed_session=None):
    if seed_session:
        profile.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(seed_session, profile.parent / "session.json")
    default = profile / "Default"
    default.mkdir(parents=True, exist_ok=True)
    downloads.mkdir(parents=True, exist_ok=True)
    (default / "Preferences").write_text(json.dumps({
        "extensions": {"ui": {"developer_mode": True}},
        "download": {"default_directory": str(downloads), "prompt_for_download": False},
        "savefile": {"default_directory": str(downloads)},
        "session": {"restore_on_startup": 1},
    }))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", required=True)
    parser.add_argument("--extension", required=True)
    parser.add_argument("--work", required=True, type=pathlib.Path)
    parser.add_argument("--shots", type=pathlib.Path)
    parser.add_argument("--label", default="run")
    parser.add_argument("--expect-mode", choices=["native", "stash-window"], required=True)
    parser.add_argument("--port", type=int, default=9341)
    parser.add_argument("--switch", action="append", default=[])
    parser.add_argument("--app-mode", action="store_true", help="the Ardia app: groups of the tabs the browser opened at start")
    parser.add_argument("--load-via-pipe", action="store_true", help="load the extension with Extensions.loadUnpacked (a branded Chrome)")
    parser.add_argument("--debug", action="store_true", help="the add-on writes its debug log to the console")
    parser.add_argument("--seed-session", type=pathlib.Path, help="an Ardia session.json put into every data dir")
    args = parser.parse_args()

    if args.work.exists():
        shutil.rmtree(args.work)
    args.work.mkdir(parents=True)
    os.chmod(args.work, 0o755)
    if args.shots:
        args.shots.mkdir(parents=True, exist_ok=True)

    server, base = serve_pages(args.work / "pages")
    data = args.work / "data"
    profile = data / "Chromium"
    downloads = args.work / "downloads"
    seed_profile(profile, downloads, args.seed_session)
    os.chmod(data, 0o700)

    try:
        if args.app_mode:
            phase_app(args, base, profile, downloads)
            return 0 if all(r["ok"] for r in RESULTS) else 1
        before, _ = phase_build_groups(args, base, profile, downloads)
        phase_restart(args, profile, downloads, before)
        if (args.work / "backup.json").exists():
            fresh = args.work / "fresh" / "Chromium"
            seed_profile(fresh, downloads, args.seed_session)
            os.chmod(fresh.parent, 0o700)
            phase_import(args, fresh, downloads)
    except Exception as problem:
        record("the run finished without an exception", False, repr(problem))
    finally:
        server.shutdown()
        (args.work / "results.json").write_text(json.dumps(RESULTS, indent=1))
        print("SUMMARY", args.label, sum(r["ok"] for r in RESULTS), "pass of", len(RESULTS), flush=True)
    return 0 if all(r["ok"] for r in RESULTS) else 1


if __name__ == "__main__":
    sys.exit(main())
