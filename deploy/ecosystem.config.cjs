module.exports = {
  apps: [{
    name: "flowstatefx-server", script: "server.js", cwd: __dirname + "/..",
    instances: 1, exec_mode: "fork", autorestart: true, max_memory_restart: "190M",
    node_args: "--max-old-space-size=128", out_file: "logs/flowstatefx-out.log",
    error_file: "logs/flowstatefx-err.log", merge_logs: true, time: true,
    env: { NODE_ENV: "production", PORT: 4500 },
  }],
};
