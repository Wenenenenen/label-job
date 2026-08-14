# 2D/3D Web 轨迹标注半自动作业工具

本工具把任务初始化、Claude 会话启动、轨迹归档、构建、页面打开、最终程序截图、质检和打包集中到一个网页控制台。Claude CLI 始终在独立窗口运行。

人工只做这些事：

1. 开始前填写任务配置和平台原始 Prompt；
2. 在 Claude 独立窗口查看执行情况并编写后续 Prompt；
3. 每轮手动截取 Claude 窗口；
4. 查看自动打开的程序页面；
5. 在网页控制台点击当前步骤的确认按钮。

工具不会自动截图 Claude 窗口，也不会再根据静默时间、进程状态或轨迹内容猜测人工操作是否完成。

## 一、首次准备

电脑需要安装 Node.js 20 或更高版本、Claude Code、Chrome 或 Edge，以及项目要求的 AgentTrack 日志采集环境。

仅首次执行：

```powershell
cd E:\WorkSpace\jianzhi\2d3d\label-job
npm install
node .\bin\label-job.js doctor
```

## 二、打开网页控制台

### Windows EXE 方式

已经生成 EXE 时，直接双击：

```text
release\label-job.exe
```

不带参数启动 EXE 会自动启动网页控制台并打开浏览器。首次启动时，程序在 EXE 所在目录创建 `jobs`；启动阶段发生异常时，错误会追加到同目录的 `label-job.log`，并显示错误提示窗口。

EXE 所在目录的 `jobs/<task_id>` 只保存控制台使用的 `task-config.json` 和 `original-prompt.md`。真正的作业目录、截图、轨迹、源码、构建产物和最终 ZIP 仍保存到该任务配置的 `task_root/<task_id>`；`task_root` 使用绝对路径时不受 EXE 放置位置影响。

EXE 已经包含本工具自身所需的 Node.js 运行时、程序代码和新建任务模板，因此启动控制台不需要执行 npm 命令。但是 Claude 生成 Vite、Webpack 等工程后仍然需要调用本机 Node.js/npm 进行安装和构建，电脑仍需安装 Node.js、Claude Code、Chrome 或 Edge。

EXE 没有商业代码签名证书。从网络下载后，Windows SmartScreen 可能在第一次启动时显示来源提示；请核对同目录 `SHA256SUMS.txt` 后再选择运行。

### 源码方式

日常直接双击：

```text
run-task.cmd
```

程序会启动本机网页控制台并自动打开浏览器。控制台只监听 `127.0.0.1`，不对局域网或互联网开放。关闭启动器窗口会停止网页控制台，但不会强制关闭已启动的 Claude 独立窗口。

备用启动方式：

```powershell
cd E:\WorkSpace\jianzhi\2d3d\label-job
node .\bin\label-job.js dashboard
```

旧命令行界面仍可通过 `run-task-cli.cmd` 使用，但日常作业无需使用。

### 构建 Windows EXE

开发者在项目根目录双击：

```text
build-exe.cmd
```

脚本会在首次构建时自动安装构建依赖，然后依次完成代码合并、模板嵌入、Node SEA 数据生成、EXE 注入和启动自检。最终产物为：

```text
release/label-job.exe
release/SHA256SUMS.txt
```

也可以在终端执行同一构建：

```powershell
npm run build:exe
```

每次构建只覆盖 `release/label-job.exe` 和 `release/SHA256SUMS.txt`，不会删除 `release/jobs`、`label-job.log` 或其他已有文件。构建 EXE 必须在 Windows 上进行，EXE 架构与构建时使用的 Node.js 架构一致。

## 三、新建和填写任务

在网页控制台点击“新建任务”，输入平台分包 ID。每个任务会生成独立配置：

```text
jobs/<task_id>/task-config.json
jobs/<task_id>/original-prompt.md
```

根目录旧版 `task-config.json` 和 `original-prompt.md` 会在第一次打开网页控制台时自动迁入对应任务，原文件保留不删除。

### 1. 填写 task-config.json

在网页编辑框填写真实信息。`tech` 数组会在最终 `manifest.json` 中保持单行。

```json
{
  "task_id": "平台分包ID",
  "track": "2d",
  "level": "L2",
  "author": "制作人姓名",
  "qc_by": "质检人员姓名",
  "req_type": "平台需求类型",
  "scene": "平台细分场景",
  "tech": ["HTML5", "CSS3", "JavaScript"],
  "has_ref_image": false,
  "prompt_file": "original-prompt.md",
  "assets_directory": "",
  "task_root": "E:\\WorkSpace\\jianzhi\\2d3d",
  "model": "opus",
  "ai_model": "Claude Opus 5 + Claude Code",
  "permission_mode": "auto",
  "build": {
    "type": "auto",
    "entry": "",
    "seed": null
  },
  "automation": {
    "open_page_after_round": true,
    "package_when_passed": true
  }
}
```

人工不填写构建命令、包管理器、输出目录或框架。程序会根据 Claude 的实际生成物识别纯静态项目、Vite、Webpack 等项目，自动安装依赖并构建。Vite 会改用相对资源路径，并处理 `file://` 双击打开时的空白问题。

如果找到唯一的 `index.html`，程序自动采用；如果 HTML 名称不固定或存在多个候选，网页任务卡会出现“填写实际 HTML 入口”，按实际相对路径填写即可。确认后程序自动反写配置，后续不再询问。

### 2. 填写平台原始 Prompt

在同一个网页编辑窗口粘贴平台原始 Prompt。程序不校验最短字数，一个字的非空 Prompt 也可以使用；空内容或纯空白内容会被阻止，并且必须删除模板自带的“请删除本行，然后完整粘贴”提示。程序会清除复制过程中列表行首多出的 Markdown 转义反斜杠，但不会改写其他正文内容。

填写完成后点击“保存”。

## 四、启动和完成一轮

点击任务卡上的“启动 / 恢复任务”。程序会：

1. 校验配置和原始 Prompt；
2. 创建标准交付目录；
3. 在独立终端中启动本任务 Claude 会话；
4. 自动发送第一轮平台原始 Prompt；
5. 归档真实 JSONL 轨迹；
6. 在网页任务卡中显示当前等待动作。

Claude 窗口标题为：

```text
LABEL-JOB-CLAUDE-<task_id>
```

每一轮按以下顺序操作：

1. 确认 Prompt 已经在对应 Claude 窗口发送，点击“确认 Prompt 已发送”；
2. 人工观察 Claude，确认它本轮确实完成后点击“确认 Claude 已执行完成”；
3. 等程序自动构建；
4. 按网页显示的目标路径，手动截取并保存 Claude 窗口截图；
5. 截图保存好后点击“确认截图已保存”；程序会验证 PNG，不正确时仍停留在当前轮；
6. 程序自动打开实际页面，人工查看后点击“确认页面已查看”；
7. 任务卡直接显示两个按钮：
   - “Y，全部完成”：结束轮次；
   - “N，继续下一轮”：回 Claude 窗口编写并发送后续 Prompt。

网页按钮会直接向对应任务的后台进程发送输入，因此不需要先按一次回车，也不会在终端行首残留 `Y` 或 `N`。

## 五、截图规范

每轮证据截图必须由人工截取对应的 Claude 独立窗口：

```text
<task_id>/screenshots/round_1_screenshot.png
<task_id>/screenshots/round_2_screenshot.png
<task_id>/screenshots/round_3_screenshot.png
```

网页会显示本轮完整保存路径。可以使用 `Win + Shift + S` 或其他截图工具。程序不执行 Claude 独立窗口自动截图。

如果截图工具先在 `screenshots` 目录生成了 `Snipaste_*.png` 等名称，点击确认后程序会尝试采用最新的非标准 PNG，并规范复制成本轮文件名。

最终 `screenshots/final_screenshot.png` 截取的是实际运行程序，由程序自动生成。截图完成后程序会立即用 Windows 默认图片程序打开该图片，网页只要求人工确认内容正确；自动打开失败时，日志会显示图片完整路径供手动查看。

## 六、轮次要求

2D 和 3D 使用相同最低轮次：

|等级|最低轮次|
|---|---:|
|L1|3|
|L2|5|
|L3|8|

轮次数量按 `round_1_screenshot.png` 开始连续存在的有效 PNG 计算。缺少中间编号会在缺口处停止计数。轨迹候选数量只作辅助警告，不代替人工截图轮次。

如果点击“Y，全部完成”时轮次不足，程序会明确提示并继续下一轮，不会提前打包。

## 七、全部轮次后的自动收尾

满足最低轮次并点击“Y，全部完成”后：

1. 关闭对应 Claude 独立窗口；
2. 点击网页中的“确认 Claude 窗口已关闭”；
3. 程序完成最终轨迹归档、构建、环境快照和交付文档；
4. 程序打开最终页面并生成 `final_screenshot.png`；
5. 人工检查最终图后点击“确认最终程序截图”；
6. 程序自动质检；
7. 无错误时生成 `<task_id>.zip`。

人工无需执行 npm 构建、文件复制、轨迹导入、session 登记、QC 或压缩命令。

## 八、同时运行多个任务

一个网页控制台可以同时启动多个任务。每个任务都有独立的：

- `jobs/<task_id>` 配置与原始 Prompt；
- Claude session 和标题窗口；
- 任务目录、构建目录及浏览器用户目录；
- 后台输入流、当前确认按钮、日志和运行状态。

每个任务固定独占一整行。运行日志默认展开，状态自动刷新不会折叠日志；只有人工点击“运行日志”标题时才会折叠或重新展开。

交付 ZIP 生成后，任务状态和按钮都会固定显示“交付包已生成”，不会继续显示“后台处理中”。

控制台使用亮色界面。已交付任务可以点击“收起”，收起后会变成只显示任务 ID 的小方块并置顶排列；点击小方块即可恢复完整任务卡。收起状态会保存在当前浏览器中。

任务按照任务配置的首次创建时间倒序排列，最新创建的任务显示在最上方；置顶小方块也遵循相同顺序。

构建过程中若 Git Bash/MSYS 的 `sh.exe` 异常退出，可能产生 `sh.exe.stackdump`。它只是 shell 崩溃诊断文件，不参与网页运行。程序会在源码同步、构建完成和打包前自动删除 `workspace/src`、`workspace/dist` 下所有 `*.stackdump`，不会将其放入交付 ZIP。

在不同任务卡上分别点击启动即可。确认按钮只作用于所属任务，不会把 `Y`、`N` 或回车发送给其他任务。同一个任务不能重复启动；任务锁也会阻止另一个旧命令行进程同时推进同一 session。

操作时根据 `LABEL-JOB-CLAUDE-<task_id>` 窗口标题确认当前 Claude 窗口，避免把截图或后续 Prompt 发到其他任务。

## 九、QC 与交付格式

每个任务的 `qc` 目录只允许两个文件：

```text
qc/qc_report.json
qc/self_check.md
```

旧的 `auto_qc_report.md`、`auto_qc_report.json` 等文件会在收尾或执行 `qc --write` 时自动清理。

`qc_report.json` 固定保留六个字段，只填写 `task_id` 和 `qc_by`；其余字段保留空值。自动质检过程结果显示在网页日志中，不写入这些空字段：

```json
{
  "task_id": "41162147",
  "result": "",
  "qc_by": "zq-姬志文",
  "qc_at": "",
  "summary": "",
  "issues": []
}
```

`self_check.md` 使用示例任务相同的“自检清单 + `[√]` 检查项 + 交付路径”结构。`manifest.json` 的 `tech` 数组固定写在一行，例如：

```json
"tech": ["HTML5", "CSS3", "JavaScript"],
```

## 十、失败后恢复

网页控制台或后台流程意外关闭但任务尚未交付时，重新双击 `label-job.exe`；源码方式则重新双击 `run-task.cmd`。在对应任务卡点击“启动 / 恢复任务”，程序会根据任务状态和 `session_id.txt` 恢复原 Claude session，不重新创建另一个任务。

对应的 Claude JSONL 轨迹文件一旦真实出现，程序就会立即把 session 写入 `session_id.txt`，不再等待整轮构建、截图和页面确认完成。首次检测尚未来得及执行时如果发生中断，程序仍会从该任务独立的临时状态文件恢复原 session，并校验任务目录、manifest 和 Claude 本地 JSONL 轨迹路径，避免跨任务混用 session。只有原 Claude 本地轨迹确实不存在或任务标识不匹配时才拒绝自动恢复。

任务卡可以展开“运行日志”查看构建或质检错误。缺少截图、入口不正确或页面构建失败时，程序保持任务目录，不生成正式 ZIP，修正后再次恢复即可。

## 十一、可选命令

日常流程无需执行以下命令，仅供排查：

```powershell
node .\bin\label-job.js doctor
node .\bin\label-job.js dashboard --no-open
node .\bin\label-job.js qc E:\WorkSpace\jianzhi\2d3d\<task_id> --write
node .\bin\label-job.js trajectory E:\WorkSpace\jianzhi\2d3d\<task_id>
```
