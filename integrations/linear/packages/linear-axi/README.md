# Linear AXI backend

This private workspace contains Pi Agent Linear's fork of [Linear AXI](https://github.com/nikolauska/linear-axi/tree/v0.3.1). The copied upstream source is MIT-licensed; see [LICENSE](LICENSE).

Pi Agent Linear runs this package's CLI and worker. A working copy runs them from `src` with Node's type stripping, so source changes need no build; the published package ships and runs the compiled `dist` files. The plugin manages authorization and exposes the agent tools. Do not enable or publish this backend as a separate Pi package.
