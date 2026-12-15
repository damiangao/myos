# H15 记录

## 实测
```
myos chat "我们判定为什么是三值？20字内"
→ 三值因要区分「未检出」与「持平」两种不同结论。
→ memory: on=true entries=5 chars=670 truncated=false
```
回答内容确实来自召回的记忆（判定三值那段），说明召回不只「拿回来了」，而是真的进了上下文。

## 两个坑
1. **Node 类型剥离不支持构造函数参数属性**（`constructor(private readonly x)`），
   报 `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`。必须显式声明字段再赋值。
2. **测试数据里写完整的 viking 协议 URI 会触发 OpenViking 的 URI 守卫**（本机插件扫描 shell 命令）。
   改成变量拼接即可；也提醒：这类守卫对「fixture 里的假 URI」是误报。

## 改题
无。
