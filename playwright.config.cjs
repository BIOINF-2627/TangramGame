const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
    testDir: './e2e',
    timeout: 30_000,
    expect: { timeout: 10_000 },
    reporter: 'list',
    use: {
        baseURL: 'http://127.0.0.1:8090',
        browserName: 'chromium',
        headless: true,
        trace: 'retain-on-failure'
    },
    webServer: {
        command: 'python3 -m http.server 8090 --directory Code',
        url: 'http://127.0.0.1:8090',
        reuseExistingServer: !process.env.CI,
        timeout: 30_000
    }
});
