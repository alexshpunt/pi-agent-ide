# Browser: a command in bash

Status: **Decided** on 2026-12-28 that the agent gets a browser as a command. The choice of `agent-browser` is a proposal, and it is implemented. See also [Programs](programs.md).

## Proposal

The package contains `agent-browser`, and our `bash` has it at the end of `PATH`. One sentence in the description of `bash` tells the agent that the command controls a browser.

```js
await bash("agent-browser open http://localhost:3000");
await bash("agent-browser set viewport 390 844");
await bash("agent-browser screenshot phone.png");
image(await read("phone.png"));
```

- It has 26 MB on Linux, and it works after an install without install scripts. Its license is Apache 2.0.
- It uses the installed Chrome. A machine without Chrome needs a download of the browser.
- It does not replace the computer use extension, which controls windows of other programs.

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
