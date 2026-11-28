---
name: root-cause-debugging
description: 定位并修复 bug 的四步法，含 Windows 环境常见坑、编码问题排查、假修复识别。
autoload: true
---

# 根因调试法

## 第一步：复现

没有稳定复现，就没有修复。先搞清楚：

- **触发条件**：什么操作会触发？
- **稳定吗**：每次都出？还是偶发？
- **报错原文**：完整的 traceback / 错误信息，不要只截最后一行

```bash
# 直接跑，把完整输出留下来
python script.py 2>&1 | tee /tmp/err.log
# 或
node app.js 2>&1
```

若无法复现，优先怀疑：环境差异、时序问题、编码问题。

## 第二步：定位

### 从报错反推

Python traceback 的最后一行是**异常类型和消息**，上面几行是**调用栈**。
栈底是入口，栈顶是出错位置 —— 但**根因往往不在栈顶**，而在传进去的数据。

### 从数据反查

```bash
# 谁产生了这个坏数据
grep -rn "变量名" src/
# 谁调用了这个函数
grep -rn "函数名(" src/
```

### 二分法

改动点很多时，注释掉一半再跑，缩小范围。

## 第三步：修

**只改根因那一处。** 修复的原则：

| 做法 | 评价 |
|---|---|
| 找到逻辑错误并改正 | ✅ 正确 |
| 加 try/except 吞掉异常 | ❌ 掩盖问题 |
| 改测试让它通过 | ❌ 自欺欺人 |
| 顺手重构整个文件 | ❌ 引入新风险 |

## 第四步：验证

用**和复现时完全相同的方法**再跑一遍。

```bash
python script.py     # 确认不再报错，且输出正确
```

验证时还要想：**这个改动会不会让别的地方坏掉？** 有关联的就一起测。

---

## Windows 环境高频坑（本项目实测踩过）

### 1. 编码问题（最常见）

现象：`UnicodeDecodeError: 'utf-8' codec can't decode byte 0xd5`

原因：Windows 的 cmd 内置命令输出 GBK，Python 的 `text=True` 默认按 UTF-8 解码。

修法：
```python
# 不要用 text=True
result = subprocess.run(cmd, shell=True, capture_output=True)
def _decode(b):
    for enc in ("utf-8", "gbk", "cp936"):
        try: return b.decode(enc)
        except (UnicodeDecodeError, LookupError): continue
    return b.decode("utf-8", errors="replace")
```

### 2. Unix 专有路径

现象：`tee: /dev/stderr: No such file or directory`

原因：Windows 没有 `/dev/stderr` 设备节点。

修法：
```bash
if [ -w /dev/stderr ] 2>/dev/null; then
  cmd 2>&1 | tee /dev/stderr
else
  cmd 2>&1
fi
```

### 3. bat 文件乱码

现象：`'緷璧栬繍琛屾椂' 不是内部或外部命令`

原因：`.bat` 存成了 UTF-8。cmd 按 GBK 读，中文全变乱码。

修法：`.bat` **只写纯 ASCII**，换行用 CRLF。中文提示放到旁边 `.txt` 里。

### 4. 路径分隔符

Python 里优先用 `pathlib.Path`，别手拼字符串。需要给 shell 时用 `str(Path(...))`。

### 5. 进程/端口残留

```bash
netstat -ano | grep :8000     # 看端口占用
taskkill //F //PID <pid>      # 杀掉
```