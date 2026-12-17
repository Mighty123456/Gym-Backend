module.exports = {
  apps: [
    {
      name: 'gym-server',
      script: 'server.js',
      instances: 'max', // Scale to available CPU cores or set to 1 for single instance
      exec_mode: 'cluster',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      kill_timeout: 5000,
      wait_ready: true,
      listen_timeout: 10000,
      env: {
        NODE_ENV: 'development'
      },
      env_production: {
        NODE_ENV: 'production',
        PORT: 5000
      }
    }
  ]
};
