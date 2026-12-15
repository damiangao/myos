# H27 搜索三件套（grep / find / ls）

## 验收
1. 三个工具注册进 harness，模型可直接调用
2. grep 递归、跳 node_modules/.git、带行号、支持 glob 限定与忽略大小写
3. 所有输出有上限，超限显式标 truncated
4. 工具调用落 `tool.called` 事件（否则「这轮用了什么」无法回溯）
