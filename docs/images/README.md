# Windows bridge screenshots / Windows 实机截图

Capture the following from a real Windows installation. A fresh Codex conversation and a disposable folder containing only a public test file keep the captures safe to publish.

请在实际运行桥接的 Windows 环境中取图。使用新建 Codex 对话和临时演示目录，目录中只放可公开的测试文件。

| File | What to capture / 画面内容 |
| --- | --- |
| [codex-model-picker.png](codex-model-picker.png) | Codex Desktop with the model picker open and Gemini 4 Neon visible alongside a GPT option. / 展开桌面模型菜单，同时看到 Gemini 4 Neon 和一个 GPT 选项。 |
| `codex-tool-handoff.png` | A Gemini 4 Neon conversation in which Codex reads a public test file and displays the tool call and its result. / 在 Neon 对话中让 Codex 读取公开测试文件，保留工具调用和结果。 |
| [bridge-usage-dashboard.png](bridge-usage-dashboard.png) | The running bridge's `http://127.0.0.1:18789/usage/ui` page after the demonstration. / 演示结束后打开本机桥接看板，保留统计周期和指标名称。 |

The Usage screenshot was captured on Windows 11 (build 26200) on 2026-12-03. The refresh time, private counts, and recent turns are obscured. The Codex Desktop tool-handoff capture is pending.

Usage 看板截图于 2026-12-03 取自 Windows 11（内部版本 26200）。画面已遮盖刷新时间、私人用量及最近回合。Codex Desktop 工具交接界面截图待补。

[Codex Desktop model picker](codex-model-picker.png) was captured on Windows on 2026-12-03 with optional AGY models enabled.

[Codex Desktop 模型菜单](codex-model-picker.png) 于 2026-12-03 在 Windows 上实拍，截图中的其他 AGY 模型为选配。

[Codex CLI tool handoff trace](codex-tool-handoff-trace.png) shows a real Windows run of commit `3a5d4ac` with Codex CLI 0.171.0. Codex read a public test file, and the bridge received the result. The provider reported a network error in its final reply.

[Codex CLI 工具交接记录](codex-tool-handoff-trace.png) 取自 Windows 上 `3a5d4ac` 与 Codex CLI 0.171.0 的真实运行日志。Codex 读取公开测试文件，桥接收到了工具结果，服务商随后返回网络错误。

Crop to the relevant UI. Redact account details, file paths, conversation history, session IDs, and private usage figures before publishing. Review the final PNGs at full size. Record the Windows/Codex version and bridge commit when adding each image, and link the checked image from both READMEs.

裁切到相关界面。发布前遮盖账号资料、文件路径、私人会话、会话标识和私人用量数字，并按原尺寸复查 PNG。添加截图时记录 Windows 和 Codex 版本及桥接提交，再从中英文 README 链接已复查的图片。
