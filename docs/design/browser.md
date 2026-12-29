# Browser: a command in bash

Status: **Decided** on 2026-12-28 that the agent gets a browser as a command. **Decided** on 2026-12-29: this command is `agent-browser`. It is implemented. See also [Programs](programs.md).

## How it works

The package contains `agent-browser`, and our `bash` has it at the end of `PATH`. One sentence in the description of `bash` tells the agent that the command controls a browser.

```js
await bash("agent-browser open http://localhost:3000");
await bash("agent-browser set viewport 390 844");
await bash("agent-browser screenshot phone.png");
image(await read("phone.png"));
```

- It has 26 MB on Linux, and it works after an install without install scripts. Its license is Apache 2.0.
- It uses the installed Chrome. A machine without Chrome needs a download of the browser.
- It does not control windows of other programs. For these, see [Computer use](computer-use.md).

## Measured

Three models got the standard Pi with `bash` and `read`, and only the name of the command. There were two tasks, one run each: order a ticket on a test page, and find the button that something covers on a phone screen, with a screenshot. All 24 runs were correct. The table has the sum of six runs.

| Command                      | Time  | Cost   | Calls |
| ---------------------------- | ----- | ------ | ----- |
| `agent-browser` 0.45.1       | 106 s | $0.046 | 45    |
| `@playwright/cli` 0.1.27     | 155 s | $0.035 | 37    |
| `chrome-devtools-axi` 0.1.46 | 236 s | $0.066 | 69    |
| No command for a browser     | 221 s | $0.170 | 40    |

- `@playwright/cli` depends on an alpha version of Playwright and puts its files into the folder of the project.
- The first `open` of `chrome-devtools-axi` failed with "No page is currently selected" in our check. This is a known issue of the project.
- Without a command, the agents used Chrome and copies of Playwright that other projects had left on this machine. A clean machine does not have them.
- Pages with a login, downloads and Windows were not tested.

### Compared with the computer use extension

Measured on 2026-12-29 on another machine, so compare the times only inside this table. The same two tasks and three models, two runs each. The models got the standard Pi with `bash` and `read`, and either `agent-browser` or the computer use extension with its skill. Each row is the sum of six runs.

| Task           | Tool            | Correct | Time  | Cost   | Calls |
| -------------- | --------------- | ------- | ----- | ------ | ----- |
| Order a ticket | `agent-browser` | 6 of 6  | 116 s | $0.027 | 50    |
| Order a ticket | Computer use    | 6 of 6  | 366 s | $0.155 | 120   |
| Phone screen   | `agent-browser` | 6 of 6  | 77 s  | $0.061 | 28    |
| Phone screen   | Computer use    | 5 of 6  | 866 s | $0.194 | 93    |

- The rows for the phone screen do not measure computer use alone. In all six runs, the model used another browser through `bash` for the screenshot, or tried to. One of these runs reached the limit of 400 s.
- Computer use controls a real window, so it also works with other programs, with browser menus and with an open desktop. `agent-browser` cannot do this.
- The models called the computer tools directly. Scripts in Codemode were not measured.
