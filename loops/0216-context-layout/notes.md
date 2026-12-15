# H16 外部上下文结构（spec）

## 用户的纠正
「OpenViking 是火山云的服务，测它的能力没意义。重要的是 context 结构划分、路径区分，
比如每个项目的 context 放在 resources 下不同目录。我在公司内部也有类似设计。」

## 由此确定的立场
- **不评估后端召回质量**（测供应商，投入产出比低，且它一变就白测）。
- **管写入结构**：作用域 / 类型 / 时间三个维度，路径要能表达它们。

## 看到的现有结构（照抄，不另造）
user/default/{memories/{preferences,entities,events/YYYY/MM/DD,experiences,cases,trajectories},
              peers/<repo>/memories, resources/<project>, skills, sessions, privacy}

## 最值钱的判断
类型维度与作用域维度必须分开：
- 按项目分一级 → 再也无法跨项目问「我的偏好是什么」
- 按类型分一级 → 项目内问题仍可用 peers/<repo> 限定

## 补的一条机制
`status: active|superseded|retired` + `supersedes:`。
旧结论和新结论同时在库里时，召回会随机命中，模型无法判断哪个有效——
这比「什么都不记得」更危险。status 是让召回结果能自我否决的唯一手段。
