# H08 记录

## 一个会被使用者觉得「不对」的行为（这是对的）
合成数据 n=40，head 真实提升 12.5pp，McNemar p=0.063：

    Δ 12.5pp  [95% CI 2.5pp, 22.5pp]  宽度 20.0pp
    判定：undetectable（CI 宽度 20pp > MDE 5pp）

直觉会喊「明明变好了」。但 40 个样本最多支持 20pp 量级的结论，
要求 5pp 精度就要 785 个 case（requiredN(5)=785）。
判定说测不出，是在忠实报告样本量，不是否定改进。

## 另一个陷阱（已修）
n=3 且三个 delta 全 1.0 时 bootstrap CI 宽度 = 0 → 会被判 better。
已加守卫：零方差 + n<30 一律测不出。

## 功效对照
requiredN(5)=785 · requiredN(10)=197 · requiredN(20)=50
