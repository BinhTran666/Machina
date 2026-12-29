# Third-party notices

Machina's original code is available under [MIT](LICENSE). Dependencies retain their respective licenses. The Rust and JavaScript lockfiles identify the resolved packages (including Tauri, React, Vite, Tailwind CSS, `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react`, `oxlint`, `oxfmt`, `@shadcn/lint`, `oxlint-plugin-react-doctor`, and `playwright-core`). The icon is generated from the repository's [SVG](apps/desktop/mark.svg) using the Tauri CLI.

Before distributing a binary, collect the license texts and required notices for the shipped dependency graph, bundled assets and runtime helpers. Record the source revision, files and applicable notice for any copied upstream code. The repository contains no copied Orca source code, assets, or brand marks.

## Contributor skills

The [skill manifest](.agents/skills.lock.json) records source repositories, exact revisions, source paths, locally modified files and installed hashes. The imported skills are development resources outside the desktop bundle. See the [catalog](docs/skills.md) for local adaptations.

| Source                         | License and attribution                                                                                                                                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| mattpocock/skills              | MIT, Matt Pocock                                                                                                                                                                |
| backnotprop/pstack             | MIT, Lauren Tan                                                                                                                                                                 |
| leonardomso/rust-skills        | MIT, Leonardo Maldonado                                                                                                                                                         |
| ScaleDockHQ/scaledock-skills   | MIT, ScaleDock                                                                                                                                                                  |
| vercel-labs/agent-skills       | MIT as declared in the two selected skill headers, Vercel. The upstream revision has no root license file. Local LICENSE files reproduce the MIT terms with author attribution. |
| microsoft/skills               | MIT, Microsoft Corporation. Additional UI design credits are retained in the skill metadata.                                                                                    |
| full-stack-skills/tauri-skills | Apache-2.0, original LICENSE.txt in each skill                                                                                                                                  |
| pierrecomputer/pierre          | Apache-2.0, Pierre Computer Company                                                                                                                                             |
| coderabbitai/skills            | MIT, CodeRabbit AI                                                                                                                                                              |
| emilkowalski/skills            | MIT, Emil Kowalski                                                                                                                                                              |
