# [PATCH] 工具目录入口（由 _fix_tool_entries.py 生成）
# tool_registry 用 spec_from_file_location 加载本文件，工具目录不在 sys.path，
# 所以不能用 `from xxx import *`。改为按绝对路径动态加载真实实现，
# 再把 langchain BaseTool 实例导出到本模块全局。
from __future__ import annotations
import importlib.util, sys
from pathlib import Path

_DIR = Path(__file__).resolve().parent
_REAL = _DIR / 'video_clip_generator.py'
_MODNAME = "_asset_" + _DIR.name.replace("-", "_")
if _MODNAME not in sys.modules:
    _spec = importlib.util.spec_from_file_location(_MODNAME, str(_REAL))
    _mod = importlib.util.module_from_spec(_spec)
    sys.modules[_MODNAME] = _mod
    _spec.loader.exec_module(_mod)
else:
    _mod = sys.modules[_MODNAME]

from langchain_core.tools import BaseTool  # noqa: E402
for _n in dir(_mod):
    _obj = getattr(_mod, _n)
    if isinstance(_obj, BaseTool):
        globals()[_n] = _obj
# [PATCH] 循环变量 _obj 本身也是 BaseTool，会被 tool_registry 的 dir(mod)
# 捡到并重复注册。删掉这些下划线临时变量，只保留真正的工具对象。
for _tmp in ("_obj", "_n", "_o"):
    globals().pop(_tmp, None)
