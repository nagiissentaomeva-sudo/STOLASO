"""Static anti-hallucination guard for Python.
Verifies syntax, that imported modules exist and that stdlib attributes used in the code really exist
in the Python runtime executing this script. Prints one JSON object. Never executes the checked file."""
import ast, sys, json, os, importlib, importlib.util, sysconfig
from types import ModuleType

SKIP = {'antigravity', 'this', 'tkinter', 'turtle', 'idlelib', 'curses', 'msvcrt', 'winreg', '_winapi'}


def is_stdlib(name):
    top = name.split('.')[0]
    names = getattr(sys, 'stdlib_module_names', None)
    if names is not None:
        return top in names
    try:
        spec = importlib.util.find_spec(top)
    except Exception:
        return False
    return bool(spec and (spec.origin == 'built-in' or (spec.origin or '').startswith(sysconfig.get_paths()['stdlib'])))


def exists(top):
    try:
        return importlib.util.find_spec(top) is not None
    except Exception:
        return False


def local_exists(base, top):
    return os.path.exists(os.path.join(base, top + '.py')) or os.path.isdir(os.path.join(base, top))


def main(path):
    base = os.path.dirname(os.path.abspath(path))
    out = {'syntax': None, 'issues': []}
    issues = out['issues']
    with open(path, encoding='utf-8') as fh:
        src = fh.read()
    try:
        compile(src, path, 'exec')
        tree = ast.parse(src)
    except SyntaxError as e:
        out['syntax'] = 'line %s: %s' % (e.lineno, e.msg)
        print(json.dumps(out)); return
    except Exception as e:
        out['syntax'] = str(e)
        print(json.dumps(out)); return

    env, shadow = {}, set()
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store): shadow.add(n.id)
        elif isinstance(n, ast.arg): shadow.add(n.arg)
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)): shadow.add(n.name)

    for n in ast.walk(tree):
        if isinstance(n, ast.Import):
            for a in n.names:
                top = a.name.split('.')[0]
                if is_stdlib(a.name) and top not in SKIP:
                    try:
                        mod = importlib.import_module(a.name)
                        env[a.asname or top] = (mod if a.asname else importlib.import_module(top), a.asname or top)
                    except Exception as e:
                        issues.append("line %d: stdlib module '%s' cannot be imported (%s)" % (n.lineno, a.name, e))
                elif not is_stdlib(a.name) and not exists(top) and not local_exists(base, top):
                    issues.append("line %d: module '%s' is not installed and is not a file of this project" % (n.lineno, top))
        elif isinstance(n, ast.ImportFrom):
            if n.level and n.level > 0: continue
            modname = n.module or ''
            top = modname.split('.')[0]
            if is_stdlib(modname) and top not in SKIP:
                try:
                    m = importlib.import_module(modname)
                except Exception as e:
                    issues.append("line %d: stdlib module '%s' cannot be imported (%s)" % (n.lineno, modname, e)); continue
                for a in n.names:
                    if a.name == '*': continue
                    if hasattr(m, a.name):
                        env[a.asname or a.name] = (getattr(m, a.name), modname + '.' + a.name)
                    else:
                        try:
                            sub = importlib.import_module(modname + '.' + a.name)
                            env[a.asname or a.name] = (sub, modname + '.' + a.name)
                        except Exception:
                            issues.append("line %d: '%s' does not exist in module '%s'" % (n.lineno, a.name, modname))
            elif not is_stdlib(modname) and not exists(top) and not local_exists(base, top):
                issues.append("line %d: module '%s' is not installed and is not a file of this project" % (n.lineno, top))

    class V(ast.NodeVisitor):
        def visit_Attribute(self, node):
            chain, cur = [], node
            while isinstance(cur, ast.Attribute):
                chain.append(cur.attr); cur = cur.value
            if isinstance(cur, ast.Name) and cur.id in env and cur.id not in shadow:
                chain.reverse()
                obj, label = env[cur.id]
                for attr in chain:
                    if not isinstance(obj, (ModuleType, type)): break
                    if not hasattr(obj, attr):
                        issues.append("line %d: '%s.%s' does not exist in this Python runtime" % (node.lineno, label, attr)); break
                    obj = getattr(obj, attr); label += '.' + attr
                return
            self.generic_visit(node)

    V().visit(tree)
    out['issues'] = sorted(set(issues))[:15]
    print(json.dumps(out))


if __name__ == '__main__':
    main(sys.argv[1])
