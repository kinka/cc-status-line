// Bun 入口:供 settings(如系统级 managed-settings.json)指定用 bun 运行 statusline.ts 的环境使用。
// 只转发 stdin/stdout 给同目录的 statusline-command.sh,渲染逻辑都在那里。
const proc = Bun.spawn([`${import.meta.dir}/statusline-command.sh`], {
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
process.exit(await proc.exited);

export {};
