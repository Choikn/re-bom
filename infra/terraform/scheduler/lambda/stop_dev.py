"""Re:bom 전원 끄기 (EventBridge Scheduler 가 stop_time 부터 일정 간격으로 부른다).

RDS 는 운영(EKS)과 개발(k3s)이 같이 쓴다. 운영도 같은 시간표로 끈다(2026-12-11 lemin 결정).

순서
1. 두 Airflow 에서 running·queued DAG run 수를 센다. 어느 쪽이든 1개 이상이면 끄지 않는다(다음 회차에 다시 본다).
   - 운영: EKS(EKS_CLUSTER) API 로 스케줄러 파드에 exec 한다. 운영 DAG(03:00 수집 등)는 여기서 돈다.
   - 개발: k3s 서버가 켜져 있으면 SSM Run Command 로 k3s 안 스케줄러에 들어간다.
   확인 자체가 실패하면 force_after(이벤트, 구간마다 다름) 전에는 끄지 않고, 그 뒤에는 끈다.
2. EC2(추가 노드 포함)를 끄고, EKS 노드 그룹(EKS_NODEGROUPS) desired 를 0 으로, RDS 가 available 이면 끈다.
   RDS 가 꺼지면 운영 웹·Airflow 도 쓸 수 없으므로 EKS 노드도 같이 끈다(2026-12-14 lemin 결정).
   이미 모두 꺼져 있으면 DAG 확인 없이 끝낸다(노드가 0 이면 EKS 확인이 늘 실패하므로).

이벤트
- {"dry_run": true}: 판단만 하고 아무것도 끄지 않는다.
- {"action": "start_eks"}: EKS 노드 그룹 desired 를 EKS_NODEGROUPS 의 수로 올린다(RDS 켜기와 같은 시각에 스케줄이 부른다).
"""

import base64
import datetime as dt
import json
import logging
import os
import socket
import ssl
import struct
import time
import urllib.parse
import urllib.request

import boto3
from botocore.exceptions import ClientError

log = logging.getLogger()
log.setLevel(logging.INFO)

SERVER_ID = os.environ["SERVER_INSTANCE_ID"]
INSTANCE_IDS = [i for i in os.environ["INSTANCE_IDS"].split(",") if i]
DB_ID = os.environ["DB_IDENTIFIER"]
TIMEZONE = os.environ.get("TIMEZONE", "Asia/Seoul")
DEFAULT_FORCE_AFTER = "23:00"
AIRFLOW_NS = os.environ.get("AIRFLOW_NAMESPACE", "airflow")
AIRFLOW_DEPLOY = os.environ.get("AIRFLOW_SCHEDULER_DEPLOYMENT", "airflow-scheduler")
EKS_CLUSTER = os.environ.get("EKS_CLUSTER", "")  # 비우면 운영 확인을 건너뛴다
REGION = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION", "ap-northeast-2")
EKS_TIMEOUT_SECONDS = 90
# 켤 때 노드 수 "on-demand=1,spot=1". 비우면 노드 그룹을 건드리지 않는다
EKS_NODEGROUPS = {
    k.strip(): int(v)
    for k, v in (p.split("=", 1) for p in os.environ.get("EKS_NODEGROUPS", "").split(",") if p.strip())
}

SSM_WAIT_SECONDS = 120

ec2 = boto3.client("ec2")
rds = boto3.client("rds")
ssm = boto3.client("ssm")
eks = boto3.client("eks")

# 스케줄러 컨테이너 안에서 도는 파이썬. 두 Airflow(k3s, EKS) 모두 이것으로 센다.
COUNT_PY = """from sqlalchemy import func, select
from airflow.models.dagrun import DagRun
from airflow.utils.session import create_session

with create_session() as session:
    n = session.scalar(
        select(func.count()).select_from(DagRun).where(DagRun.state.in_(("running", "queued")))
    )
print(f"RUNNING_DAG_RUNS={n}")
"""

# 서버에서 root 로 돈다. 마지막 줄에 RUNNING_DAG_RUNS=<n> 또는 NO_AIRFLOW 를 찍는다.
CHECK_SCRIPT = f"""#!/bin/bash
set -euo pipefail
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
if ! kubectl get --raw /readyz --request-timeout=20s >/dev/null 2>&1; then
  echo "k8s API not ready" >&2; exit 2
fi
# Deployment 와 StatefulSet 을 함께 찾는다(차트가 로그 PVC 를 켜면 스케줄러가 StatefulSet 이 된다).
# 조회 자체가 실패하면 set -e 로 스크립트가 실패해 unknown 이 된다. 둘 다 없을 때만 Airflow 없음으로 본다.
target=$(kubectl -n {AIRFLOW_NS} get deploy,statefulset --field-selector metadata.name={AIRFLOW_DEPLOY} -o name --request-timeout=20s | head -n1)
if [ -z "$target" ]; then
  echo NO_AIRFLOW; exit 0
fi
timeout 90 kubectl -n {AIRFLOW_NS} exec -i "$target" -c scheduler -- python - <<'PY'
{COUNT_PY}PY
"""


def _now():
    try:
        from zoneinfo import ZoneInfo

        return dt.datetime.now(ZoneInfo(TIMEZONE))
    except Exception:  # 시간대 DB 가 없을 때: 서울 고정
        return dt.datetime.now(dt.timezone(dt.timedelta(hours=9)))


def _instances():
    res = ec2.describe_instances(InstanceIds=INSTANCE_IDS)
    return {i["InstanceId"]: i for r in res["Reservations"] for i in r["Instances"]}


def _check_dags():
    """('idle'|'busy'|'unknown', 설명)"""
    info = ssm.describe_instance_information(
        Filters=[{"Key": "InstanceIds", "Values": [SERVER_ID]}]
    )["InstanceInformationList"]
    if not info or info[0].get("PingStatus") != "Online":
        return "unknown", "SSM agent not online"

    cmd = ssm.send_command(
        InstanceIds=[SERVER_ID],
        DocumentName="AWS-RunShellScript",
        Comment="rebom dev-power: running DAG check",
        Parameters={"commands": [CHECK_SCRIPT], "executionTimeout": ["110"]},
        TimeoutSeconds=60,
    )["Command"]["CommandId"]

    deadline = time.time() + SSM_WAIT_SECONDS
    while time.time() < deadline:
        time.sleep(3)
        try:
            inv = ssm.get_command_invocation(CommandId=cmd, InstanceId=SERVER_ID)
        except ClientError as e:
            if e.response["Error"]["Code"] == "InvocationDoesNotExist":
                continue
            raise
        status = inv["Status"]
        if status in ("Pending", "InProgress", "Delayed"):
            continue
        out = inv.get("StandardOutputContent", "").strip()
        if status != "Success":
            err = inv.get("StandardErrorContent", "").strip()[-500:]
            return "unknown", f"check {status}: {err}"
        last = out.splitlines()[-1] if out else ""
        if last == "NO_AIRFLOW":
            return "idle", "airflow scheduler deployment not found"
        return _count_verdict(out)
    return "unknown", "SSM command timed out"


def _count_verdict(out):
    """출력에서 RUNNING_DAG_RUNS=<n> 줄을 찾는다(Airflow 로그가 앞뒤로 섞여 나온다)."""
    for line in reversed(out.splitlines()):
        if line.startswith("RUNNING_DAG_RUNS="):
            n = int(line.split("=", 1)[1])
            return ("busy" if n > 0 else "idle"), f"running/queued dag runs = {n}"
    return "unknown", f"unexpected output: {out[-300:]}"


# ── 운영(EKS) Airflow 확인: kubectl 없이 EKS API 로 스케줄러 파드에 exec ──
# 권한: 이 Lambda 역할의 EKS access entry(그룹 rebom:power-guard) + airflow 네임스페이스 Role
#       (infra/k8s/power-guard). pods get·list, pods/exec 만.


def _eks_token():
    """aws eks get-token 과 같은 방식: STS GetCallerIdentity 서명 URL 을 토큰으로 쓴다."""
    from botocore.signers import RequestSigner

    session = boto3.session.Session()
    sts = session.client("sts", region_name=REGION)
    signer = RequestSigner(
        sts.meta.service_model.service_id, REGION, "sts", "v4", session.get_credentials(), session.events
    )
    url = signer.generate_presigned_url(
        {
            "method": "GET",
            "url": f"https://sts.{REGION}.amazonaws.com/?Action=GetCallerIdentity&Version=2011-06-15",
            "body": {},
            "headers": {"x-k8s-aws-id": EKS_CLUSTER},
            "context": {},
        },
        region_name=REGION,
        expires_in=60,
        operation_name="",
    )
    return "k8s-aws-v1." + base64.urlsafe_b64encode(url.encode()).decode().rstrip("=")


def _eks_ssl_context(ca_b64):
    ctx = ssl.create_default_context()
    ctx.load_verify_locations(cadata=base64.b64decode(ca_b64).decode())
    return ctx


def _ws_exec(host, path, token, ctx, timeout):
    """쿠버네티스 exec 웹소켓(v4.channel.k8s.io)을 열어 stdout(채널 1)을 모아 돌려준다. 입력은 보내지 않는다."""
    raw = socket.create_connection((host, 443), timeout=timeout)
    sock = ctx.wrap_socket(raw, server_hostname=host)
    key = base64.b64encode(os.urandom(16)).decode()
    sock.sendall(
        (
            f"GET {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\n"
            f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: v4.channel.k8s.io\r\n\r\n"
        ).encode()
    )
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = sock.recv(4096)
        if not chunk:
            raise RuntimeError("exec: connection closed during handshake")
        buf += chunk
    head, buf = buf.split(b"\r\n\r\n", 1)
    status = head.split(b"\r\n", 1)[0].decode(errors="replace")
    if " 101 " not in status + " ":
        raise RuntimeError(f"exec: {status}")

    def read(n):
        nonlocal buf
        while len(buf) < n:
            chunk = sock.recv(65536)
            if not chunk:
                raise EOFError
            buf += chunk
        out, buf = buf[:n], buf[n:]
        return out

    out, err = bytearray(), bytearray()
    try:
        while True:
            b0, b1 = read(2)
            n = b1 & 0x7F
            if n == 126:
                n = struct.unpack(">H", read(2))[0]
            elif n == 127:
                n = struct.unpack(">Q", read(8))[0]
            mask = read(4) if b1 & 0x80 else None
            data = read(n)
            if mask:
                data = bytes(c ^ mask[i % 4] for i, c in enumerate(data))
            opcode = b0 & 0x0F
            if opcode == 8:  # close
                break
            if opcode in (1, 2) and data:  # 첫 바이트가 채널: 1 stdout, 2 stderr, 3 상태(JSON)
                (out if data[0] == 1 else err).extend(data[1:])
    except EOFError:
        pass
    finally:
        sock.close()
    return out.decode(errors="replace"), err.decode(errors="replace")


def _check_eks():
    """('idle'|'busy'|'unknown', 설명). EKS_CLUSTER 가 비어 있으면 idle(확인 안 함)."""
    if not EKS_CLUSTER:
        return "idle", "EKS check disabled"
    try:
        c = eks.describe_cluster(name=EKS_CLUSTER)["cluster"]
        if c.get("status") != "ACTIVE":
            return "unknown", f"cluster {c.get('status')}"
        host = urllib.parse.urlparse(c["endpoint"]).hostname
        ctx = _eks_ssl_context(c["certificateAuthority"]["data"])
        token = _eks_token()

        q = urllib.parse.urlencode({"labelSelector": "component=scheduler"})
        req = urllib.request.Request(
            f"https://{host}/api/v1/namespaces/{AIRFLOW_NS}/pods?{q}", headers={"Authorization": f"Bearer {token}"}
        )
        with urllib.request.urlopen(req, context=ctx, timeout=20) as r:
            pods = json.load(r)["items"]
        running = [p["metadata"]["name"] for p in pods if p.get("status", {}).get("phase") == "Running"]
        if not running:
            # 스케줄러가 없거나 재시작 중: 돌던 작업을 알 수 없다
            return "unknown", f"no running scheduler pod ({len(pods)} found)"

        params = [("container", "scheduler"), ("stdout", "true"), ("stderr", "true")]
        params += [("command", c) for c in ("python", "-c", COUNT_PY)]
        path = f"/api/v1/namespaces/{AIRFLOW_NS}/pods/{running[0]}/exec?" + urllib.parse.urlencode(params)
        out, err = _ws_exec(host, path, token, ctx, EKS_TIMEOUT_SECONDS)
        verdict, detail = _count_verdict(out)
        if verdict == "unknown" and err:
            detail += f" stderr: {err.strip()[-300:]}"
        return verdict, "eks " + detail
    except Exception as e:  # 권한·네트워크·API 오류: 모른다로 본다(force_after 전에는 끄지 않음)
        return "unknown", f"eks check failed: {type(e).__name__}: {str(e)[:300]}"


# ── 운영 EKS 노드 그룹 켜고 끄기: desired 만 바꾼다(min 0, max 는 infra/terraform/eks) ──


def _nodegroup_desired():
    """{노드 그룹: 지금 desired}. 노드 그룹 설정이 없으면 {}"""
    if not (EKS_CLUSTER and EKS_NODEGROUPS):
        return {}
    return {
        g: eks.describe_nodegroup(clusterName=EKS_CLUSTER, nodegroupName=g)["nodegroup"]["scalingConfig"]["desiredSize"]
        for g in EKS_NODEGROUPS
    }


def _set_desired(group, n):
    eks.update_nodegroup_config(clusterName=EKS_CLUSTER, nodegroupName=group, scalingConfig={"desiredSize": n})


def start_eks(dry_run=False):
    result = {"time": _now().isoformat(timespec="minutes"), "action": "start_eks", "dry_run": dry_run, "started": {}}
    current = _nodegroup_desired()
    if not current:
        result["decision"] = "skip: EKS node groups not configured"
        log.info(json.dumps(result, ensure_ascii=False))
        return result
    result["desired_before"] = current
    for g, want in EKS_NODEGROUPS.items():
        if current[g] >= want:  # 사람이 더 늘려 둔 것은 줄이지 않는다
            continue
        if not dry_run:
            _set_desired(g, want)
        result["started"][g] = want
    if not result["started"]:
        result["decision"] = "nothing to start"
    else:
        result["decision"] = ("dry-run: would start " if dry_run else "started ") + json.dumps(result["started"])
    log.info(json.dumps(result, ensure_ascii=False))
    return result


def handler(event, context):
    event = event or {}
    if event.get("action") == "start_eks":
        return start_eks(bool(event.get("dry_run")))
    dry_run = bool(event.get("dry_run"))
    force_after = event.get("force_after") or DEFAULT_FORCE_AFTER
    now = _now()
    result = {
        "time": now.isoformat(timespec="minutes"),
        "window": event.get("window"),
        "dry_run": dry_run,
        "stopped": [],
    }

    instances = _instances()
    server = instances.get(SERVER_ID)
    server_state = server["State"]["Name"] if server else "missing"
    result["server_state"] = server_state

    if server_state == "pending":
        result["decision"] = "skip: server is starting"
        log.info(json.dumps(result, ensure_ascii=False))
        return result

    nodegroups = _nodegroup_desired()
    nodes_up = [g for g, n in nodegroups.items() if n > 0]
    result["eks_nodegroups"] = nodegroups
    to_stop = [i for i, v in instances.items() if v["State"]["Name"] == "running"]
    db_state = rds.describe_db_instances(DBInstanceIdentifier=DB_ID)["DBInstances"][0]["DBInstanceStatus"]
    result["db_state"] = db_state
    if not to_stop and not nodes_up and db_state != "available":
        result["decision"] = "nothing to stop"
        log.info(json.dumps(result, ensure_ascii=False))
        return result

    checks = {"eks": _check_eks}  # 운영: k3s 서버가 꺼져 있어도 본다
    if server_state == "running":
        checks["k3s"] = _check_dags
    for name, check in checks.items():
        verdict, detail = check()
        result[f"dag_check_{name}"] = f"{verdict}: {detail}"
        if verdict == "busy":
            result["decision"] = f"skip: DAG running ({name})"
            log.info(json.dumps(result, ensure_ascii=False))
            return result
        if verdict == "unknown" and now.strftime("%H:%M") < force_after:
            result["decision"] = f"skip: could not check DAGs ({name}, force after {force_after})"
            log.warning(json.dumps(result, ensure_ascii=False))
            return result

    if dry_run:
        result["decision"] = f"dry-run: would stop EC2 {to_stop}, EKS node groups {nodes_up}" + (
            " and RDS" if db_state == "available" else ""
        )
        log.info(json.dumps(result, ensure_ascii=False))
        return result

    if to_stop:
        ec2.stop_instances(InstanceIds=to_stop)
        result["stopped"] += to_stop
    for g in nodes_up:
        try:
            _set_desired(g, 0)
            result["stopped"].append(f"eks/{g}")
        except ClientError as e:  # 노드 그룹이 업데이트 중 등. 다음 회차에 다시 본다
            result.setdefault("eks_error", []).append(f"{g}: {e}")
    if db_state == "available":
        try:
            rds.stop_db_instance(DBInstanceIdentifier=DB_ID)
            result["stopped"].append(DB_ID)
        except ClientError as e:  # 막 다른 상태로 바뀐 경우. 다음 회차에 다시 본다
            result["db_error"] = str(e)

    result["decision"] = "stopped" if result["stopped"] else "nothing to stop"
    log.info(json.dumps(result, ensure_ascii=False))
    return result
