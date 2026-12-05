# Visual output and file tool notices

| Upstream | Revision | License | Use in Vesper |
| --- | --- | --- | --- |
| [Aurora0134/dsh-visual-output](https://github.com/Aurora0134/dsh-visual-output/tree/686fb56b8420f2fc02e772edea4f11af8ddfdbe8) | `686fb56b8420f2fc02e772edea4f11af8ddfdbe8` | [MIT, Aurora0134](https://github.com/Aurora0134/dsh-visual-output/blob/686fb56b8420f2fc02e772edea4f11af8ddfdbe8/LICENSE) | Unmodified SVG normalizer, chart parser and layout, and component-card parser. `guide.txt` contains the text exported by upstream `src/guide.js`. Vesper supplies its own DOM renderer. |
| [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079) | `841f76d3c51966375ebed9b25512ebce4ac02079` | [MIT, DeepSeek](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/LICENSE) | Reference for line-window reads and structured results, workspace discovery and unique literal edits. Vesper implements these in Rust within its own approval and path policy. |

The portable and installer payloads put the original license texts alongside this notice as `DshVisualOutput-LICENSE.txt` and `DeepSeekHarness-LICENSE.txt`.

Audited Harness sources include [read.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/fs/tool-fs/src/read.ts), [edit.ts](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/fs/tool-fs/src/edit.ts) and the [file search package](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079/packages/fs/tool-fs-search). Vesper's search matches literal text or filenames and may filter by extension. The Harness runtime, Cordis, packaged ripgrep, and its other dependencies are outside this integration.

The visual renderer constructs DOM elements from validated data. It accepts both the upstream README's `stack.items` spelling and the parser's `stack.children` spelling. GenUI action widgets are passive and inline images must be base64 raster images. Mermaid fences show source in the desktop build. The upstream CDN loader and Mermaid engine are outside this integration.
