#!/usr/bin/env python3
# store-submit.py — Microsoft Store 送審一貫作業（inkstone/arcrun-rag#501）
# 上傳 msix → commit（按重新提交）→ 輪詢到離開 PendingCommit 才算送出。
# 只上傳沒 commit 不算送審（2026-12-25 Leo 教訓）。
# 憑證走環境變數：MS_STORE_TENANT_ID / MS_STORE_CLIENT_ID / MS_STORE_CLIENT_SECRET
# 用法：store-submit.py <appId> <msix...>
import json, os, sys, time, urllib.request, urllib.parse, zipfile, tempfile

APP = sys.argv[1]
PACKAGES = sys.argv[2:]
BASE = "https://manage.devcenter.microsoft.com/v1.0/my/applications"

def token():
    data = urllib.parse.urlencode({
        "grant_type": "client_credentials",
        "client_id": os.environ["MS_STORE_CLIENT_ID"],
        "client_secret": os.environ["MS_STORE_CLIENT_SECRET"],
        "resource": "https://manage.devcenter.microsoft.com",
    }).encode()
    req = urllib.request.Request(
        f"https://login.microsoftonline.com/{os.environ['MS_STORE_TENANT_ID']}/oauth2/token", data=data)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)["access_token"]

TOK = token()
def api(method, path, payload=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method, headers={
        "Authorization": f"Bearer {TOK}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            body = r.read()
            return r.status, json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")

if os.environ.get("CHECK_SUBMISSION"):
    st, res = api("GET", f"/{APP}/submissions/{os.environ['CHECK_SUBMISSION']}/status")
    print("status", st, res); sys.exit(0)
st, app = api("GET", f"/{APP}")
print("app", st, app.get("primaryName"), "pendingSubmission:", bool(app.get("pendingApplicationSubmission")))
assert st == 200, app
if app.get("pendingApplicationSubmission"):
    old = app["pendingApplicationSubmission"]["id"]
    st, res = api("DELETE", f"/{APP}/submissions/{old}")
    print("刪掉舊的未提交草稿", old, st)

st, sub = api("POST", f"/{APP}/submissions")
print("create submission", st, sub.get("id"), sub.get("status"))
assert st in (200, 201), sub
sid = sub["id"]
for p in sub.get("applicationPackages", []):
    p["fileStatus"] = "PendingDelete"
for f in PACKAGES:
    sub["applicationPackages"].append({
        "fileName": os.path.basename(f), "fileStatus": "PendingUpload",
        "minimumDirectXVersion": "None", "minimumSystemRam": "None"})
st, res = api("PUT", f"/{APP}/submissions/{sid}", sub)
print("update", st)
assert st in (200, 202), res

with tempfile.NamedTemporaryFile(suffix=".zip", delete=False) as tf:
    with zipfile.ZipFile(tf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in PACKAGES:
            z.write(f, os.path.basename(f))
    zip_path = tf.name
req = urllib.request.Request(sub["fileUploadUrl"], data=open(zip_path, "rb").read(), method="PUT",
                             headers={"x-ms-blob-type": "BlockBlob"})
with urllib.request.urlopen(req, timeout=600) as r:
    print("upload zip", r.status)

st, res = api("POST", f"/{APP}/submissions/{sid}/commit")
print("commit（按重新提交）", st, res)
assert st in (200, 202), res
for i in range(30):
    time.sleep(20)
    st, res = api("GET", f"/{APP}/submissions/{sid}/status")
    status = res.get("status")
    print("status", status, res.get("statusDetails", {}))
    if status not in ("PendingCommit", "CommitStarted"):
        break
assert status not in ("PendingCommit", "CommitStarted", None), f"還沒真的送出：{status}"
print(f"✅ 已送審，submission {sid} 狀態 {status}")
