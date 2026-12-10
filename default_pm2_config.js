module.exports = {
  apps : [{
		name   : "p3_api",
		script : "./app.js",
		cwd: "/p3_api",
		instances: 1,
		exec_mode: "cluster",
		log_file: "/logs/p3_api.log",
		combine_logs: true,
		// app.js drains in-flight requests on SIGINT for up to shutdown_grace_ms (30s);
		// pm2's default kill_timeout (1.6s) would SIGKILL it long before that.
		kill_timeout: 35000,
		// Timestamp every line, including startup output that has no timestamp of its own.
		log_date_format: "YYYY-MM-DD HH:mm:ss.SSS Z"
	}]
}
