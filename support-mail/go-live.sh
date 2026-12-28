#!/usr/bin/env bash
# go-live.sh — 開通 support@arcrun.dev 來信自動開票與從 support@ 回信（inkstone/arcrun-rag#462、#465）。
# 寫入正式環境：只在 AHub 簽核之後跑。任何一步失敗就停，訊息說停在哪。不印任何金鑰或信箱。
#
#   bash support-mail/go-live.sh --check                 只讀：檢查前置與現況，不寫任何東西
#   bash support-mail/go-live.sh                         Arcrun 工作區預設 <本 repo>/matrix/arcrun，可用 ARCRUN_ROOT 指定
#
# 需要的環境變數：AHUB_NS_LEO21C、UNCLE6_CF_API_KEY、CLOUDFLARE_ACCOUNT_ID_UNCLE6。
# 回滾：Email 路由規則改回 forward（目的地沒變）即時生效；其他步驟不影響現有收信。
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
CYPHER=https://arcrun-cypher-executor.leo21c.workers.dev
ZONE=f95f68f6a22c0e3d29d6be5ff4fa9d5b
RULE=e9314d9a10d740b9aeb047f5d2e02738
RULE_URL="https://api.cloudflare.com/client/v4/zones/$ZONE/email/routing/rules/$RULE"
WORKER=arcrun-support-mail
: "${AHUB_NS_LEO21C:?}" "${UNCLE6_CF_API_KEY:?}" "${CLOUDFLARE_ACCOUNT_ID_UNCLE6:?}"
export CLOUDFLARE_API_TOKEN="$UNCLE6_CF_API_KEY" CLOUDFLARE_ACCOUNT_ID="$CLOUDFLARE_ACCOUNT_ID_UNCLE6"
# AHub 與它的金鑰在 AHUB_NS_LEO21C 這個工作區；ARCRUN_NS_LEO21C 是另一個（幾乎是空的），寫錯了票會開到看不到的地方
export NS="$AHUB_NS_LEO21C"

step() { echo; echo "== $*"; }
cf() { curl -sS --fail-with-body -H "Authorization: Bearer $UNCLE6_CF_API_KEY" "$@"; }

step "0 前置檢查（只讀）"
rule_json="$(cf "$RULE_URL")"
printf %s "$rule_json" | python3 -c '
import json,sys
r=json.load(sys.stdin)["result"]
assert [m.get("value") for m in r["matchers"]]==["support@arcrun.dev"], "路由規則不是 support@"
print("support@ 現在的動作：", r["actions"][0]["type"], "（啟用）" if r["enabled"] else "（停用）")'
# 轉寄目的地從現行規則讀回，只進變數、不印
FORWARD_TO="$(printf %s "$rule_json" | python3 -c '
import json,sys
a=json.load(sys.stdin)["result"]["actions"][0]
print(a["value"][0] if a["type"]=="forward" else "")')"
curl -sS --fail-with-body "$CYPHER/credentials" -H "X-Arcrun-API-Key: $NS" | python3 -c '
import sys
t=sys.stdin.read()
for n in ("ahub_intake_arcrun_support","support_reply_key"):
    print("credential",n,"已存在（本次會換新值）" if n in t else "尚未建立")'
if [ "${1:-}" = "--check" ]; then echo; echo "只做檢查，沒有寫任何東西。"; exit 0; fi
# 重跑（路由已經是 worker）：轉寄目的地的 Secret 第一次就寫好了，不再動它
ROUTED="$(printf %s "$rule_json" | python3 -c 'import json,sys;a=json.load(sys.stdin)["result"]["actions"][0];print(a["type"]=="worker" and a.get("value")==[sys.argv[1]])' "$WORKER")"
[ -n "$FORWARD_TO" ] || [ "$ROUTED" = True ] || { echo "路由不是 forward 也不是 $WORKER，停。" >&2; exit 1; }
ARCRUN_ROOT="${ARCRUN_ROOT:-$REPO/matrix/arcrun}"
[ -f "$ARCRUN_ROOT/workflows/ahub/build.mjs" ] || { echo "找不到 Arcrun 工作區：$ARCRUN_ROOT（用 ARCRUN_ROOT 指定）" >&2; exit 1; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# 把同一個新亂數寫進 credential 中心與 Worker Secret；值只走 stdin
put_key() { # $1=credential 名 $2=service $3=前綴 $4..=wrangler secret put 參數
  local name="$1" svc="$2" key; key="$3$(openssl rand -hex 24)"; shift 3
  printf %s "$key" | python3 -c 'import json,sys;print(json.dumps({"name":sys.argv[1],"value":sys.stdin.read(),"service":sys.argv[2],"sensitivity":"high"}))' "$name" "$svc" \
    | curl -sS --fail-with-body -o /dev/null -X POST "$CYPHER/credentials" -H "X-Arcrun-API-Key: $NS" -H 'Content-Type: application/json' --data-binary @-
  printf %s "$key" | npx --yes wrangler secret put "$@" >/dev/null
  echo "$name：credential 中心與 Worker Secret 已寫入同一個值"
}

step "1 AHub 收件路由 ahub__intake_arcrun_support（leo21c）"
echo '{"sources":[{"source":"arcrun_support","repo":"inkstone/arcrun-rag","label":"user"}]}' > "$TMP/sources.json"
mkdir -p "$TMP/out"
( cd "$ARCRUN_ROOT" && AHUB_INTAKE_SOURCES="$TMP/sources.json" AHUB_OUT_DIR="$TMP/out" node workflows/ahub/build.mjs >/dev/null )
node "$REPO/support-mail/make-intake-workflow.mjs" "$TMP/out/ahub.app.json" arcrun_support > "$TMP/intake.json"
curl -sS --fail-with-body -o /dev/null -w '路由推送 HTTP %{http_code}\n' -X POST "$CYPHER/webhooks/named" \
  -H "X-Arcrun-API-Key: $NS" -H 'Content-Type: application/json' --data-binary "@$TMP/intake.json"

step "2 收信 Worker（uncle6）"
cd "$REPO/support-mail"
npm install --silent
npx --yes wrangler deploy
put_key ahub_intake_arcrun_support ahub-intake intk_ INTAKE_KEY --name "$WORKER"
[ -z "$FORWARD_TO" ] || printf %s "$FORWARD_TO" | npx --yes wrangler secret put FORWARD_TO --name "$WORKER" >/dev/null
printf %s "$CYPHER/webhooks/named/$NS/ahub__intake_arcrun_support/query" | npx --yes wrangler secret put INTAKE_URL --name "$WORKER" >/dev/null
echo "INTAKE_URL 已寫入（FORWARD_TO 只在第一次寫）"

step "3 回信端點（arcrun-landing）與回信金鑰"
cd "$REPO"
npx --yes wrangler deploy --config landing/wrangler.toml
put_key support_reply_key support-reply "" SUPPORT_REPLY_KEY --config landing/wrangler.toml

step "4 回信工作流 support_reply_mail（leo21c）"
python3 - "$REPO/workflows/support-reply-mail.yaml" "$CYPHER" <<'PY'
import json,os,sys,urllib.request,yaml
path,C=sys.argv[1],sys.argv[2]
def post(url,data):
    h={'User-Agent':'arcrun-go-live','Content-Type':'application/json','X-Arcrun-API-Key':os.environ['NS']}
    with urllib.request.urlopen(urllib.request.Request(url,data=json.dumps(data).encode(),headers=h),timeout=120) as r: return r.status,json.loads(r.read())
wf=yaml.safe_load(open(path,encoding='utf-8'))
_,c=post(C+'/cypher/search',{'triplets':wf['flow'],'mode':'compile'})
g=c['cypher']
for n in g['nodes']:
    cfg=dict(wf['config'].get(n['id'],{}))
    if cfg:
        comp=cfg.pop('component',None); n['componentId']=comp or n.get('componentId'); n['data']={**n.get('data',{}),**cfg}
s,r=post(C+'/webhooks/named',{'name':wf['name'],'graph':{'id':wf['name'],'name':wf['name'],**g},'config':wf['config'],'description':wf['description'],'check':'strict'})
a=r.get('anonymous_trigger') or {}
print('工作流推送 HTTP',s,'匿名可觸發：',a.get('allowed'))
if a.get('allowed') is not False: sys.exit('匿名仍可觸發，停（不切換收信）')
PY

step "5 正式收信切到 $WORKER"
printf %s "$rule_json" | python3 -c '
import json,sys
r=json.load(sys.stdin)["result"]
print(json.dumps({"name":r.get("name"),"enabled":True,"priority":r.get("priority",0),"matchers":r["matchers"],"actions":[{"type":"worker","value":[sys.argv[1]]}]}))' "$WORKER" \
  | cf -X PUT "$RULE_URL" -H 'Content-Type: application/json' --data-binary @- >/dev/null
cf "$RULE_URL" | python3 -c '
import json,sys
a=json.load(sys.stdin)["result"]["actions"][0]
print("support@ 現在的動作：",a["type"],a.get("value"))'
echo
echo "完成。接著：arcrun_app_keep id=ahub kind=workflow item=ahub__intake_arcrun_support；寄一封標明測試的信到 support@ 驗收。"
