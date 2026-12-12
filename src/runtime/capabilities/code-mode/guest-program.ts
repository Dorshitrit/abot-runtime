// Only this fixed interpreter runs in the guest. Model input is parsed as syntax
// and visited explicitly. Model input is never converted to executable bytecode.
export const codeModeGuestProgram = String.raw`
import sys
try:
    import ast
    import base64
    import json
    import math
except ImportError:
    print('{"kind":"error","reason":"guest_python_unavailable"}')
    sys.exit(0)
if sys.version_info < (3, 9):
    print('{"kind":"error","reason":"guest_python_unavailable"}')
    sys.exit(0)

class ScriptError(Exception):
    pass

def require(condition, reason):
    if not condition:
        raise ScriptError(reason)

def identifier(name):
    return isinstance(name, str) and name.isascii() and name.isidentifier() and not name.startswith("_")

def literal(value):
    if type(value) is int:
        require(abs(value) <= (1 << 53) - 1, "number_out_of_range")
    elif type(value) is float:
        require(math.isfinite(value), "number_out_of_range")
    else:
        require(type(value) in (type(None), bool, str), "unsupported_literal")
    return value

def inspect_expression(node, defined):
    if isinstance(node, ast.Constant):
        literal(node.value)
        return
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        require(isinstance(node.operand, ast.Constant) and type(node.operand.value) in (int, float), "unsupported_expression")
        literal(-node.operand.value)
        return
    if isinstance(node, ast.Name):
        require(node.id in defined, "unknown_variable")
        return
    if isinstance(node, ast.Subscript):
        inspect_expression(node.value, defined)
        require(isinstance(node.slice, ast.Constant), "invalid_index")
        key = node.slice.value
        require(type(key) is str or (type(key) is int and 0 <= key <= (1 << 53) - 1), "invalid_index")
        return
    if isinstance(node, ast.List):
        for item in node.elts:
            inspect_expression(item, defined)
        return
    if isinstance(node, ast.Dict):
        keys = set()
        for key, value in zip(node.keys, node.values):
            require(isinstance(key, ast.Constant) and type(key.value) is str and key.value not in keys, "invalid_object_key")
            keys.add(key.value)
            inspect_expression(value, defined)
        return
    raise ScriptError("unsupported_expression")

def inspect_return(node, defined):
    if isinstance(node, ast.Name):
        require(node.id in defined, "unknown_variable")
        return
    if isinstance(node, ast.Subscript):
        inspect_return(node.value, defined)
        inspect_expression(node, defined)
        return
    if isinstance(node, ast.List):
        require(node.elts, "expected_result_reference")
        for item in node.elts:
            inspect_return(item, defined)
        return
    if isinstance(node, ast.Dict):
        inspect_expression(node, defined)
        require(node.values, "expected_result_reference")
        for value in node.values:
            inspect_return(value, defined)
        return
    raise ScriptError("expected_result_reference")

def inspect_call(node, source, operations, defined):
    require(isinstance(node, ast.Call) and isinstance(node.func, ast.Name), "unknown_operation")
    operation = ast.get_source_segment(source, node.func)
    if operation == "call":
        require(not node.keywords and len(node.args) == 2, "expected_exact_call")
        target, controls = node.args
        require(isinstance(target, ast.Constant) and type(target.value) is str, "expected_operation_literal")
        operation = target.value
        require(operation in operations, "unknown_operation")
        require(isinstance(controls, ast.Dict), "expected_control_object")
        inspect_expression(controls, defined)
        pairs = [(key.value, value) for key, value in zip(controls.keys, controls.values)]
        require(all(key.strip() and key == key.strip() for key, _ in pairs), "invalid_control")
        return operation, pairs
    require(operation in operations, "unknown_operation")
    require(not node.args, "expected_keyword_controls")
    pairs = []
    seen = set()
    for keyword in node.keywords:
        require(identifier(keyword.arg) and keyword.arg not in seen, "invalid_control")
        # Python normalizes bare identifiers. Keep plugin control keys exact.
        spelling = ast.get_source_segment(source, keyword).partition("=")[0].strip()
        require(spelling == keyword.arg, "invalid_control")
        seen.add(keyword.arg)
        inspect_expression(keyword.value, defined)
        pairs.append((keyword.arg, keyword.value))
    return operation, pairs

def inspect_script(source, operations, call_limit):
    tree = ast.parse(source, mode="exec")
    require(sum(1 for _ in ast.walk(tree)) <= 384, "script_too_complex")
    body = tree.body
    require(2 <= len(body) <= call_limit + 1 and isinstance(body[-1], ast.Return), "expected_calls_and_return")
    defined = set()
    steps = []
    for step in body[:-1]:
        require(isinstance(step, ast.Assign) and len(step.targets) == 1 and isinstance(step.targets[0], ast.Name), "expected_assignment")
        name = step.targets[0].id
        require(identifier(name) and name != "call" and name not in defined and name not in operations, "invalid_variable")
        operation, controls = inspect_call(step.value, source, operations, defined)
        steps.append((name, operation, controls))
        defined.add(name)
    inspect_return(body[-1].value, defined)
    return steps, body[-1].value

def read_value(node, values):
    if isinstance(node, ast.Name):
        return values[node.id]
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.UnaryOp):
        return -node.operand.value
    if isinstance(node, ast.List):
        return [read_value(item, values) for item in node.elts]
    if isinstance(node, ast.Dict):
        return {key.value: read_value(value, values) for key, value in zip(node.keys, node.values)}
    container = read_value(node.value, values)
    key = node.slice.value
    if type(container) is list and type(key) is int and key < len(container):
        return container[key]
    if type(container) is dict and type(key) is str and key in container:
        return container[key]
    raise ScriptError("result_path_unavailable")

def next_step(packet):
    # Validate all statements, including future operation names and return
    # expressions, before allowing the first call to leave the guest.
    steps, result = inspect_script(packet["script"], set(packet["operations"]), packet["callLimit"])
    history = packet["results"]
    require(len(history) <= len(steps), "invalid_history")
    values = {}
    for index, (name, operation, expressions) in enumerate(steps):
        if index == len(history):
            controls = {key: read_value(value, values) for key, value in expressions}
            return {"kind": "call", "index": index, "operation": operation, "controls": controls}
        values[name] = history[index]
    return {"kind": "return", "index": len(history), "value": read_value(result, values)}

def encode_frame(frame, limit):
    # A script can reference the same result more than once. Stop expanding
    # it as soon as the actual encoded response would exceed the transport cap.
    parts = []
    length = 0
    for part in json.JSONEncoder(ensure_ascii=True, allow_nan=False, separators=(",", ":")).iterencode(frame):
        length += len(part)
        require(length < limit, "reply_too_large")
        parts.append(part)
    return "".join(parts)

try:
    packet = json.loads(base64.b64decode(sys.argv[1], validate=True))
    print(encode_frame(next_step(packet), packet["replyLimit"]))
except ScriptError as error:
    print(json.dumps({"kind": "error", "reason": str(error)}))
except (SyntaxError, TypeError, ValueError, RecursionError, OverflowError):
    print(json.dumps({"kind": "error", "reason": "invalid_script"}))
`;
