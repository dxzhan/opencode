#!/usr/bin/env bash
# check-mock-assertion.sh — 检测「被测函数本体被 Mock 替换后仍以其名义断言」的假绿测试
#
# 失效形态（P102）：测试把被测函数换成 AsyncMock/MagicMock，然后**直接调用它**，
# 并断言结果等于 mock 预设的 return_value —— 实现被删光也会绿。
#
# 判据（保守，避免误伤「mock 依赖、测 API 映射」的正常测试）：
#   1. 测试函数内把名字 T 赋值为 Mock 构造；
#   2. 同一函数内**直接调用** T(...)，并把结果赋给变量 R；
#   3. 断言里出现 R；
#   4. 测试函数名包含 T 的词元（说明它声称测的就是 T）。
# 四条全中才判红。只做静态分析，不执行测试。
#
# 契约：check-mock-assertion: OK / 有问题时 exit 1。
# 自检：`bash check-mock-assertion.sh --self-test`（1 正控 + 1 反向样本，全在 mktemp 内自清）。
set -uo pipefail
AI="${AI_DIR:-$HOME/.ai}"

detect_proj() {
    local root cur a
    if [ -n "${AI_PROJECT:-}" ]; then
        case "$AI_PROJECT" in /*) root="$AI_PROJECT";; *) root="$PWD/$AI_PROJECT";; esac
        [ -f "$root/.ai/STACKS.md" ] || return 2
        printf %s "$root"; return 0
    fi
    cur="$(cd "$PWD" 2>/dev/null && pwd -P)" || return 1
    while :; do
        a="$cur/.ai"
        if [ -f "$a/STACKS.md" ] && [ "$(cd "$a" 2>/dev/null && pwd -P)" != "$(cd "$AI" 2>/dev/null && pwd -P)" ]; then
            printf %s "$cur"; return 0
        fi
        [ "$cur" = "/" ] && break
        cur="$(dirname "$cur")"
    done
    return 1
}

if [ "${1:-}" = "--self-test" ]; then
    tmp="$(mktemp -d /tmp/ai-gate-XXXXXX)"
    trap 'rm -rf "${tmp:-}"' EXIT
    mkdir -p "$tmp/backend/app/tests" "$tmp/.ai"
    : > "$tmp/.ai/STACKS.md"
    cat > "$tmp/backend/app/tests/test_bad.py" <<'PY'
from unittest.mock import AsyncMock

async def test_foo_does_work():
    foo = AsyncMock(return_value=42)
    result = await foo()
    assert result == 42
PY
    cat > "$tmp/backend/app/tests/test_good.py" <<'PY'
from unittest.mock import AsyncMock

async def test_api_maps_service_result(client):
    service.run = AsyncMock(return_value=42)
    response = client.get("/x")
    assert response == 42
PY
    rc=0
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" >"$tmp/bad.out" 2>&1
    bad=$?
    # 好用例单独扫：把坏文件移走
    mv "$tmp/backend/app/tests/test_bad.py" "$tmp/bad.saved"
    AI_PROJECT="$tmp" bash "${BASH_SOURCE[0]}" >"$tmp/good.out" 2>&1
    good=$?
    if [ "$bad" -ne 1 ]; then echo "  ✗ 自检：坏样本未被拒（rc=$bad）"; rc=1; else echo "  ✓ 自检：坏样本被拒"; fi
    if [ "$good" -ne 0 ]; then echo "  ✗ 自检：好样本被误伤（rc=$good）"; rc=1; else echo "  ✓ 自检：好样本放行"; fi
    exit "$rc"
fi

echo "── 假绿测试（Mock 替换被测函数仍以其名义断言）──"
PROJ="$(detect_proj)" || true
if [ -z "${PROJ:-}" ]; then
    echo "  · 未检测到项目根（范围收窄，不冒充全绿）"
    echo "check-mock-assertion: OK"
    exit 0
fi

python3 - "$PROJ" <<'PY'
import ast
import pathlib
import re
import sys

root = pathlib.Path(sys.argv[1])
files = sorted(root.glob("backend/app/tests/**/test_*.py"))
hits = []


def is_mock(call):
    if not isinstance(call, ast.Call):
        return False
    f = call.func
    name = f.id if isinstance(f, ast.Name) else (f.attr if isinstance(f, ast.Attribute) else "")
    return name in {"Mock", "MagicMock", "AsyncMock"}


def unwrap_await(node):
    while isinstance(node, ast.Await):
        node = node.value
    return node


for path in files:
    try:
        tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
    except SyntaxError as exc:
        print(f"  ✗ {path}: 语法错误，无法判定：{exc}")
        hits.append((str(path), 0, "parse-error"))
        continue

    parents = {}
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[child] = node

    for fn in [n for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name.startswith("test_")]:
        tokens = set(re.split(r"[^a-z0-9]+", fn.name.lower()))
        # 形态 A：局部名字被 Mock 替换（T = AsyncMock(...)）
        mocked = set()
        for node in ast.walk(fn):
            if isinstance(node, ast.Assign) and is_mock(unwrap_await(node.value)):
                for target in node.targets:
                    if isinstance(target, ast.Name):
                        mocked.add(target.id)

        # 形态 B：测试内自定义类实现被测方法（repo.count() 走的是测试自己的代码）
        local_classes = {n.name for n in ast.walk(fn) if isinstance(n, ast.ClassDef)}
        instances = set()
        for node in ast.walk(fn):
            if not isinstance(node, ast.Assign):
                continue
            v = unwrap_await(node.value)
            if isinstance(v, ast.Call) and isinstance(v.func, ast.Name) and v.func.id in local_classes:
                for t in node.targets:
                    if isinstance(t, ast.Name):
                        instances.add(t.id)
        local_methods = {
            n.name for n in ast.walk(fn)
            if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n is not fn
        }

        # test 名必须声称测的就是被替换/重写的函数（保守收敛，避免误伤依赖 mock）
        subjects = mocked | (local_methods if instances else set())
        if not (subjects & tokens):
            continue

        results = set()
        for node in ast.walk(fn):
            call = unwrap_await(node)
            if not isinstance(node, (ast.Assign, ast.Await)):
                continue
            value = unwrap_await(node.value) if isinstance(node, ast.Assign) else call
            if not isinstance(value, ast.Call):
                continue
            f = value.func
            target = ""
            if isinstance(f, ast.Name):
                target = f.id if f.id in mocked else ""
            elif isinstance(f, ast.Attribute) and isinstance(f.value, ast.Name):
                # 只认「测试内自定义类的实例 . 方法」—— 不认外部依赖的 mock
                target = f.attr if (f.value.id in instances and f.attr in local_methods) else ""
            if not target:
                continue
            parent = parents.get(node)
            if isinstance(parent, ast.Assign):
                for t in parent.targets:
                    if isinstance(t, ast.Name):
                        results.add(t.id)

        if not results:
            continue
        for node in ast.walk(fn):
            if not isinstance(node, ast.Assert):
                continue
            used = {n.id for n in ast.walk(node.test) if isinstance(n, ast.Name)}
            if used & results:
                hits.append((str(path), node.lineno, fn.name))
                break

if hits:
    print(f"  ✗ 发现 {len(hits)} 处自指断言（被测函数被 Mock 替换）：")
    for path, line, fn in hits:
        print(f"      {path}:{line}  {fn}")
    sys.exit(1)

print(f"  · 扫描 {len(files)} 个测试文件，未发现自指断言")
PY
rc=$?
if [ "$rc" -ne 0 ]; then
    echo "check-mock-assertion: FAIL"
    exit 1
fi
echo "check-mock-assertion: OK"
exit 0
