# H09 记录

## 修完后的结果（10 case × 2 臂）
```
有效配对 10/10      跳过 0
Δ 0.0pp  [95% CI -6.3pp, 5.6pp]  宽度 11.9pp
win 3 · loss 2 · tie 5
判定：undetectable（宽度 11.9pp > MDE 5pp）
耗时 agent 126s / judge 134s   并发 4/6
tokens agent=65,511 judge=155,277
```

## 三件事值得记
1. **耗时 30+ 分钟 → 4 分钟**：靠并发 + 减少无用调用，不是靠换便宜模型。
2. **grok 的输出膨胀**：6 个条目判定了 7.7k token/次（reasoning）。改短输出格式后从 77s 降到 28s，
   但仍比 glm 慢 4 倍。等有账单要核一下它的真实单价。
3. **并发下存储必须隔离**：durable 的 session sqlite 不能被多个 Harness 实例共享。
   现在每 run 一个 home，代价是文件数膨胀（见 loops/index.md 的债）。

## 结论
链路跑通了：recipe → harness（两档模型）→ 事件 → rubric → judge → 配对比较 → 三值判定。
结论是「测不出」——这是对的，n=10 本来只能支持 24pp 量级的差异。

## 改题
无。
