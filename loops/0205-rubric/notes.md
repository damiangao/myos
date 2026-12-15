# H05 记录

## 交付
`src/eval/rubric.ts`（解析+校验）、`src/eval/score.ts`（打分+recallPrecision）、
`evalsets/rubrics/delivery-check.rubric.yaml`（从历史打回聚类的初版 3 条）。

## 一个刻意没有做的选择
没有把 trait 分面做成加权求和。分面只用于报告（「可运维性 2/3」这种），
因为分面之间不可通约——把「完整性」和「可读性」加权相加的系数是拍出来的，会让总分虚增一种并不存在的精确感。

## 改题
无。
