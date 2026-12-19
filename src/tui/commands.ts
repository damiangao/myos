/**
 * Slash commands: in-session, not CLI subcommands.
 *
 * Source of the convention: Claude Code generates CLAUDE.md via `/init` in a session; pi has no such command.
 * MYOS follows the former — **no invented CLI subcommands**.
 *
 * `/init` is not "render a template into a file"; it hands the agent a task: read the repo, write AGENTS.md.
 * That way the content comes from the actual code rather than guesses.
 */
export const INIT_PROMPT = `请为当前仓库写一份 AGENTS.md（若已存在则在其基础上补充，不要覆盖已有内容）。

先读仓库：目录结构、README、包管理文件、测试与构建脚本、CI 配置。
然后写这几节，内容必须来自你实际读到的文件，不要猜：
1. 这是什么（一句话）
2. 怎么跑（安装/启动/测试的真实命令）
3. 约定（agent 每次都要遵守的规则，例如改动必须过测试、某目录不要动）
4. 禁止（例如不要执行 git push、不要改生产配置）

只写事实，读不到的就写「未知」并说明你查了哪些位置。`;

export interface SlashContext {
  /** Session settings (read-only view) */
  settings: () => Promise<string>;
  /** Current keybindings */
  hotkeys: () => Promise<string>;
  /** Custom template command: returns the expanded prompt, or undefined when unknown */
  template?: (name: string, args: string) => Promise<string | undefined>;
  /** `/skill:<name>`: returns a prompt built from the skill body, or undefined when unknown */
  skillAsCommand?: (name: string, args: string) => Promise<string | undefined>;
  /** Ask the model. `display` is what the transcript shows as the user line (e.g. /init); text is the model prompt. */
  ask: (text: string, display?: string) => Promise<unknown>;
  /** Explicit goal control: start/view/pause/resume/clear and host-driven continuation rounds. */
  goal?: (args: string) => Promise<void>;
  /** Background delegate control: list/status/cancel. */
  delegate?: (args: string) => Promise<void>;
  exit: () => Promise<void>;
  state: () => void;
  help: () => void;
  note: (text: string) => void;
  newSession: () => Promise<void>;
  resume: (n?: string) => Promise<void>;
  model: (name?: string) => Promise<void>;
  thinking: (level?: string) => Promise<void>;
  /** Read-only route explanation (`/routes` lists bindings, `/routes <name|policy:<name>>` explains one). */
  routes?: (name?: string) => Promise<unknown>;
  trust: () => Promise<void>;
  reload: () => Promise<void>;
  /** Session tree rows for the interactive picker */
  treeList?: () => Promise<{ id: string; depth: number; label: string; description: string }[]>;
  tree: () => Promise<string>;
  fork: () => Promise<string>;
  clone: () => Promise<string>;
  btw: (question: string) => Promise<string>;
  name: (name?: string) => Promise<string>;
  session: () => Promise<string>;
  compact: (instructions?: string) => Promise<string>;
  copy: () => Promise<string>;
  export: (dir?: string) => Promise<string>;
}

export const HELP = `命令：
  /new             开一个新会话
  /resume <id>     切到某个会话（id 或唯一前缀）
  /model [名字]    换模型（weak / strong / opus / provider/model；不带参数列全部）
  /routes [name|policy:<name>]  只读查看 route 绑定、固定角色与解释（裸名优先固定角色，policy: 限定策略 route，无预留、无联网）
  /thinking [lvl]  查看当前档位或设置模型支持的思考等级
  /reload          重新加载扩展与 skills（写完新工具后用）
  /trust           记住这个目录的项目信任（下次不再跳过项目级 skills）
  /fork            从这处分叉出新会话
  /clone           复制当前会话
  /tree            看会话树（分叉关系）
  /btw <问题>      旁问：用当前上下文回答，不写进历史
  /name [名字]     给会话起名 / 查看当前名字
  /session         会话信息与统计（模型、上下文、累计用量）
  /settings        全屏下修改 weak / strong 默认模型与思考档位，纯文本模式查看设置
  /hotkeys         看快捷键
  /compact [指令]  手动压缩上下文
  /copy            复制最后一条回答
  /export [目录]   把会话导出成 Markdown
  /note <一句话>   记下判断（「这不对」）——绑定到最近一次运行，原文不改
  /goal [选项] <目标> [:: 文件1,文件2]  显式目标：时间/轮次限制、停止判据，宿主自动续行
  /goal status|pause|resume [--minutes N]|clear  查看 / 暂停 / 继续 / 清除目标
  /delegate [list|status <id>|cancel <id>|reply <id> <问题序号> <答复>|guide <id> <引导>]  查看、停止、答复或引导后台委派任务
  /init            让 agent 读仓库并写 AGENTS.md（不覆盖已有内容）
  /state           看 STATE.md 的机器段（最近运行）
  /exit            退出
其它输入直接发给模型。`;

/** true means handled: do not send it to the model */
export async function handleSlash(input: string, c: SlashContext): Promise<boolean> {
  const t = input.trim();
  if (!t.startsWith('/')) return false;
  const [cmd, ...rest] = t.slice(1).split(/\s+/);
  switch (cmd) {
    case 'note': c.note(rest.join(' ').trim()); return true;
    case 'trust': await c.trust(); return true;
    case 'reload': await c.reload(); return true;
    case 'new': await c.newSession(); return true;
    case 'resume':
      // No argument opens the picker (how pi and Claude Code use it)
      await c.resume(rest[0]); return true;
    case 'model': await c.model(rest[0]); return true;
    case 'thinking': await c.thinking(rest[0]); return true;
    case 'routes':
    case 'route': {
      if (!c.routes) { c.help(); return true; }
      // The host wrapper shows the returned text; this only dispatches.
      await c.routes(rest[0] === 'explain' ? rest[1] : rest[0]);
      return true;
    }
    case 'fork': await c.fork(); return true;
    case 'clone': await c.clone(); return true;
    case 'tree': await c.tree(); return true;
    case 'btw': {
      const q = rest.join(' ').trim();
      if (!q) { c.help(); return true; }
      await c.btw(q); return true;
    }
    case 'name': await c.name(rest.join(' ').trim() || undefined); return true;
    case 'session': await c.session(); return true;
    case 'settings': await c.settings(); return true;
    case 'hotkeys': await c.hotkeys(); return true;
    case 'compact': await c.compact(rest.join(' ').trim() || undefined); return true;
    case 'copy': await c.copy(); return true;
    case 'export': await c.export(rest[0]); return true;
    case 'goal':
      if (!c.goal) { c.help(); return true; }
      await c.goal(rest.join(' ')); return true;
    case 'delegate':
      if (!c.delegate) { c.help(); return true; }
      await c.delegate(rest.join(' ')); return true;
    case 'init': await c.ask(INIT_PROMPT, '/init'); return true;
    case 'state': c.state(); return true;
    case 'exit':
    case 'q': await c.exit(); return true;
    default: {
      // `/skill:<name>` takes precedence over templates
      if (cmd.startsWith('skill:') && c.skillAsCommand) {
        const expanded = await c.skillAsCommand(cmd.slice('skill:'.length), rest.join(' '));
        if (expanded !== undefined) { await c.ask(expanded); return true; }
      }
      if (c.template) {
        const expanded = await c.template(cmd, rest.join(' '));
        if (expanded !== undefined) { await c.ask(expanded); return true; }
      }
      c.help();
      return true;
    }
  }
}
