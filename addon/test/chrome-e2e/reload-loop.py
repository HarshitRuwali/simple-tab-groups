"""Import a backup again and again and watch the service worker the add-on's reload leaves behind.

python3 -I reload-loop.py --browser <chrome binary> --extension <addon/dist-chrome> --work <scratch dir>
                          [--cycles <n>] [--fresh-profile] [--new-tabs] [--from page|closed-page] [--idle-page <path>]
                          [--watch] [--bump-version] [--deadline <s>] [--port <n>] [--label <name>]
                          [--load-via-pipe] [--seed-session <file>] [--switch <flag>]...

Each cycle imports a small backup with BG.restoreBackup (the add-on reloads itself after it), then waits for a worker
that finished init and checks the groups. The browser log (console messages of the workers included) tells whether a
worker never got its APIs: "No SW", or no chrome.* at all (docs/DESIGN-CHROME.md §6). Prints one CYCLE line per cycle
and a TOTAL line; writes cycles.json. Runs under a display (xvfb-run), as e2e.py does.

--fresh-profile  every cycle starts the browser with a new profile and imports right after the first init (as the
            e2e's import phase does); the log of each cycle is <work>/profile-<n>.log
--new-tabs  every cycle imports three groups of new urls, so the restore opens six tabs right before the reload; the
            tabs of the last cycle are closed first
--from      page: the import is sent from the add-on's popup page in a popup window, left open (as the e2e does);
            closed-page: that page closes its window right after sending
--idle-page a page of the add-on (a path in it, as help/stg-unsupported-url.html) kept open in a background tab
--watch     writes the service worker versions, registrations and worker targets CDP reports to <work>/<profile>-events.jsonl
--bump-version  writes a new version into <extension>/manifest.json before each import, so a worker that reports the
            old version from chrome.runtime.getManifest() was evaluated against the renderer's copy of the unloaded add-on
--deadline  seconds to wait for a working worker after each import"""

import argparse
import importlib.util
import json
import pathlib
import re
import shutil
import sys
import os
import threading
import time
import urllib.request

spec = importlib.util.spec_from_file_location("e2e", pathlib.Path(__file__).with_name("e2e.py"))
e2e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e)

WORKER_LINE = re.compile(r"CONSOLE.*source: chrome-extension://[a-p]{32}/background\.js")
NO_SW = re.compile(r"No SW")
NO_BINDINGS = re.compile(r"Cannot read properties of undefined \(reading '(onMessage|local|session|runtime|tabs|storage)'\)|chrome is not defined")
FAILED = re.compile(r"Uncaught")


def worker_targets(browser, extension_id):
    return [t for t in browser.targets() if t["type"] == "service_worker" and t["url"] == f"chrome-extension://{extension_id}/background.js"]


def wait_working_worker(browser, extension_id, deadline):
    """Seconds until a worker of the add-on finished init, the worker targets seen meanwhile and the popups opened to wake one."""
    start = time.time()
    seen, nudges = [], 0
    probed, probes = set(), []
    time.sleep(3)
    last_worker = time.time()
    while time.time() - start < deadline:
        workers = worker_targets(browser, extension_id)
        for target in workers:
            if target["targetId"] not in seen:
                seen.append(target["targetId"])
        if workers:
            last_worker = time.time()
            browser.sessions.clear()
            session = browser.cdp.call("Target.attachToTarget", {"targetId": workers[0]["targetId"], "flatten": True}).get("result", {}).get("sessionId")
            inited = session and browser.ev(session, "inited", "typeof localStorage === 'object' && Object.entries(localStorage).find(([k]) => k.endsWith('/inited'))?.[1] === 'true'", quiet=True)
            if inited is True:
                browser.sessions[workers[0]["targetId"]] = session
                return round(time.time() - start, 1), seen, nudges, probes
            if session and workers[0]["targetId"] not in probed:
                probed.add(workers[0]["targetId"])
                probe = browser.ev(session, "worker without init", "({version: chrome.runtime?.getManifest?.().version ?? null, "
                                   "storage: typeof chrome.storage, at: Date.now()})", quiet=True)
                probes.append({"target": workers[0]["targetId"][:8], "seconds": round(time.time() - start, 1), **(probe if isinstance(probe, dict) else {"probe": probe})})
            if session:
                if time.time() - start > deadline - 3:
                    browser.ev(session, "worker state at the deadline", "({keys: typeof localStorage === 'object' ? Object.keys(localStorage) : typeof localStorage, "
                               "errors: typeof localStorage === 'object' ? JSON.parse(localStorage.getItem('Logger/errors') ?? '[]').map(e => JSON.stringify(e.args).slice(-500)) : null})")
                browser.cdp.call("Target.detachFromTarget", {"sessionId": session})
        elif time.time() - last_worker > 20:
            browser.cdp.call("Target.createTarget", {"url": f"chrome-extension://{extension_id}/popup/popup.html", "newWindow": True})
            nudges += 1
            last_worker = time.time()
        time.sleep(1)
    return None, seen, nudges, probes


def close_popups(stg):
    stg.ev("close popups", "chrome.windows.getAll({windowTypes: ['popup']}).then(w => Promise.all(w.map(x => chrome.windows.remove(x.id)))).then(() => 'closed')", quiet=True)
    stg.page = None


class Watcher:
    """The service worker versions and registrations of the profile, and the worker targets, as CDP reports them."""

    def __init__(self, browser, path):
        version = json.load(urllib.request.urlopen(f"http://127.0.0.1:{browser.port}/json/version", timeout=5))
        self.cdp = e2e.Socket(version["webSocketDebuggerUrl"])
        self.cdp.sock.settimeout(None)
        self.out = open(path, "a")
        self.cdp.call("Target.setDiscoverTargets", {"discover": True})
        page = next(t for t in self.cdp.call("Target.getTargets")["result"]["targetInfos"] if t["type"] == "page")
        session = self.cdp.call("Target.attachToTarget", {"targetId": page["targetId"], "flatten": True})["result"]["sessionId"]
        self.cdp.call("ServiceWorker.enable", {}, session)
        threading.Thread(target=self.read, daemon=True).start()

    def mark(self, text):
        self.out.write(json.dumps({"t": round(time.time(), 3), "mark": text}) + "\n")
        self.out.flush()

    def read(self):
        while True:
            try:
                message = json.loads(self.cdp.receive())
            except Exception:
                return
            method = message.get("method", "")
            params = message.get("params", {})
            if method.startswith("ServiceWorker."):
                items = params.get("versions") or params.get("registrations") or []
                items = [i for i in items if "chrome-extension://" in (i.get("scriptURL") or i.get("scopeURL") or "")]
                if not items:
                    continue
                params = items
            elif method.startswith("Target.target"):
                info = params.get("targetInfo", {})
                if method != "Target.targetDestroyed" and info.get("type") != "service_worker":
                    continue
            else:
                continue
            self.out.write(json.dumps({"t": round(time.time(), 3), "m": method, "p": params}) + "\n")
            self.out.flush()


def start_browser(args, name, base):
    profile = args.work / name / "Chromium"
    downloads = args.work / "downloads"
    e2e.seed_profile(profile, downloads, args.seed_session)
    os.chmod(profile.parent, 0o700)
    browser = e2e.Browser(args, profile, downloads, f"{name}.log", restore=False)
    stg = e2e.Stg(browser)
    inited = stg.wait_inited()
    window_id = stg.ev("main window", "chrome.windows.getAll({windowTypes: ['normal']}).then(w => w[0].id)", quiet=True)
    if not args.fresh_profile:
        stg.ev("first tab to alpha-1", f"chrome.tabs.query({{windowId: {window_id}}}).then(t => chrome.tabs.update(t[0].id, {{url: '{base}/alpha-1.html'}})).then(t => t.id)", quiet=True)
        stg.ev("open beta-1", f"chrome.tabs.create({{windowId: {window_id}, url: '{base}/beta-1.html', active: false}}).then(t => t.id)", quiet=True)
        time.sleep(2)
    print(f"{name}: inited {inited}, extension {stg.id}", flush=True)
    browser.watcher = Watcher(browser, args.work / f"{name}-events.jsonl") if args.watch else None
    return browser, stg


def run_cycle(args, cycle, base, browser, stg):
    query = f"?c={cycle}" if args.new_tabs else ""
    page = lambda name: {"url": f"{base}/{name}.html{query}", "title": name}
    many = args.new_tabs or args.fresh_profile
    backup = {"groups": [
        {"title": "Alpha", "tabs": [page("alpha-1"), page("alpha-2")]},
        {"title": "Beta", "tabs": [page("beta-1"), page("beta-2")]},
        {"title": "Gamma", "tabs": [page("gamma-1"), page("delta-1")]},
    ] if many else [
        {"title": "Alpha", "tabs": [page("alpha-1"), page("alpha-2")]},
        {"title": "Beta", "tabs": [page("beta-1")]},
    ]}
    if args.new_tabs and cycle > 1 and not args.fresh_profile:
        stg.ev("close the tabs of the last cycle", "chrome.tabs.query({}).then(t => chrome.tabs.remove(t.filter(x => /[?]c=\\d+$/.test(x.url || x.pendingUrl || '')).map(x => x.id))).then(() => 'closed')", quiet=True)
        time.sleep(1)
    extension_id = stg.id
    version = None
    if args.bump_version:
        manifest_path = pathlib.Path(args.extension) / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        version = ".".join(manifest["version"].split(".")[:3] + [str(int(time.time()) % 60000)])
        manifest["version"] = version
        manifest_path.write_text(json.dumps(manifest, indent=1))
    if args.idle_page and not getattr(browser, "idle_page_open", False):
        stg.ev("open an idle page of the add-on", f"chrome.tabs.create({{url: chrome.runtime.getURL({json.dumps(args.idle_page)}), active: false}}).then(t => t.id)", quiet=True)
        browser.idle_page_open = True
        time.sleep(1)
    offset = browser.log_path.stat().st_size
    stg.open_control_page()
    close = "setTimeout(() => window.close(), 50); " if args.source == "closed-page" else ""
    started = time.time()
    if browser.watcher:
        browser.watcher.mark(f"import {cycle}")
    browser.ev(stg.page, "import", f"browser.runtime.sendMessage({{action: 'BG.restoreBackup', args: [{json.dumps(backup)}, true], "
               f"breadcrumbs: {{name: 'Error', message: 'import', stack: ''}}}}).catch(e => String(e)); {close}'sent'", quiet=True)
    for session in list(browser.sessions.values()):
        browser.cdp.call("Target.detachFromTarget", {"sessionId": session})
    browser.sessions.clear()

    seconds, seen, nudges, probes = wait_working_worker(browser, extension_id, args.deadline)
    if browser.watcher:
        browser.watcher.mark(f"working worker {cycle}: {seconds}")
    groups_ok = None
    errors = None
    if seconds is not None:
        stg = e2e.Stg(browser)
        stg.open_control_page()
        groups = e2e.wait_until(lambda: [g for g in stg.groups() if g["tabs"]] and stg.groups(), tries=20, delay=1) or []
        restored = sorted((e2e.clean_title(g["title"]), len(g["tabs"])) for g in groups)
        expected = sorted((g["title"], len(g["tabs"])) for g in backup["groups"])
        groups_ok = restored == expected
        errors = stg.errors()
        close_popups(stg)
    time.sleep(1)
    with open(browser.log_path, errors="replace") as log:
        log.seek(offset)
        text = log.read()
    worker_lines = [line.strip() for line in text.splitlines() if WORKER_LINE.search(line)]
    refused = [line[:240] for line in worker_lines if NO_SW.search(line) or NO_BINDINGS.search(line) or FAILED.search(line)]
    row = {"cycle": cycle, "noSw": sum(bool(NO_SW.search(line)) for line in refused),
           "noBindings": sum(bool(NO_BINDINGS.search(line)) for line in refused), "refusedLines": len(refused),
           "secondsToWorkingWorker": seconds, "workerTargets": len(seen), "nudges": nudges, "groupsOk": groups_ok,
           "groups": None if groups_ok else restored if seconds is not None else None,
           "errors": errors, "firstRefused": refused[:2], "probes": probes, "version": version, "elapsed": round(time.time() - started, 1)}
    print("CYCLE", json.dumps(row), flush=True)
    return row, stg


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", required=True)
    parser.add_argument("--extension", required=True)
    parser.add_argument("--work", required=True, type=pathlib.Path)
    parser.add_argument("--cycles", type=int, default=20)
    parser.add_argument("--new-tabs", action="store_true")
    parser.add_argument("--fresh-profile", action="store_true")
    parser.add_argument("--watch", action="store_true")
    parser.add_argument("--bump-version", action="store_true")
    parser.add_argument("--idle-page")
    parser.add_argument("--from", dest="source", choices=["page", "closed-page"], default="page")
    parser.add_argument("--label", default="loop")
    parser.add_argument("--port", type=int, default=9351)
    parser.add_argument("--switch", action="append", default=[])
    parser.add_argument("--load-via-pipe", action="store_true")
    parser.add_argument("--seed-session", type=pathlib.Path)
    parser.add_argument("--deadline", type=int, default=150)
    args = parser.parse_args()
    args.switch += ["--enable-features=LogJsConsoleMessages", "--log-level=0"]

    if args.work.exists():
        shutil.rmtree(args.work)
    args.work.mkdir(parents=True)
    os.chmod(args.work, 0o755)
    server, base = e2e.serve_pages(args.work / "pages")
    cycles, crashes, browser = [], [], None
    try:
        for cycle in range(1, args.cycles + 1):
            if browser is None or args.fresh_profile:
                browser, stg = start_browser(args, f"profile-{cycle}" if args.fresh_profile else "profile", base)
            row, stg = run_cycle(args, cycle, base, browser, stg)
            cycles.append(row)
            if args.fresh_profile:
                alive, bad = browser.stop()
                crashes += bad if alive else ["browser died"] + bad
                shutil.rmtree(args.work / f"profile-{cycle}", ignore_errors=True)
                browser = None
            if row["secondsToWorkingWorker"] is None:
                break
    except Exception as problem:
        print("EXCEPTION", repr(problem), flush=True)
    finally:
        if browser:
            alive, bad = browser.stop()
            crashes += bad if alive else ["browser died"] + bad
        server.shutdown()
        (args.work / "cycles.json").write_text(json.dumps(cycles, indent=1))
        print("TOTAL", args.label, json.dumps({
            "cycles": len(cycles),
            "cyclesWithRefusedStart": sum(bool(c["refusedLines"]) for c in cycles),
            "cyclesWithNoSw": sum(bool(c["noSw"]) for c in cycles),
            "cyclesWithNoBindings": sum(bool(c["noBindings"]) for c in cycles),
            "cyclesSlowerThan10s": sum((c["secondsToWorkingWorker"] or 999) > 10 for c in cycles),
            "recovered": sum(c["secondsToWorkingWorker"] is not None for c in cycles),
            "groupsOk": sum(bool(c["groupsOk"]) for c in cycles),
            "crashLines": crashes[:3],
        }), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
