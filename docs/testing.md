# Testing

This repository has three test layers: unit tests for sensor and scoring logic, integration tests for the game and WebSocket input, and a browser E2E test for the RehaPiano control flow.

## Requirements

- Node.js 24 or later
- Python 3 for the Playwright test's local static HTTP server
- Chromium for browser E2E tests

Install the JavaScript test dependency with:

```sh
npm ci
```

## Unit tests

The unit tests use Node's built-in test runner and require no browser or physical RehaPiano device.

```sh
node --test tests/motion-score.test.cjs tests/rehapiano-input.test.cjs
```

- `tests/rehapiano-input.test.cjs` covers sample validation, orientation mapping, grip detection, cursor input, wrist rotation, and flip gestures.
- `tests/motion-score.test.cjs` checks feature extraction, episode segmentation, scoring, and model validation against reference data.

## Integration tests

The integration tests exercise multiple production modules together.

```sh
node --test tests/rehapiano-game.test.cjs tests/rehapiano-websocket.integration.test.cjs
```

- `tests/rehapiano-game.test.cjs` runs the real game geometry, snapping, RehaPiano input, and score collection in a simulated DOM. Sensor samples, animation frames, and time are controlled by the test harness; no physical device is needed.
- `tests/rehapiano-websocket.integration.test.cjs` opens a local WebSocket connection, sends a RehaPiano-format sample stream through the production parser and input controller, and checks that a sustained grip invokes the game grab action.

## Browser E2E test

The Playwright test serves the real `Code/` application over HTTP and uses Chromium. It connects the browser to a local WebSocket test server, sends sensor samples, and verifies calibration and cursor-driven piece movement. It also checks that the page reports no uncaught JavaScript errors.

The test supplies six fixed example tangrams through a lightweight Worker fixture instead of running the slow random puzzle generator. The application UI, RehaPiano WebSocket handling, cursor, and game geometry are real. The test checks that a piece moves; it does not try to solve a puzzle or emulate a physical glove.

Install the browser once:

```sh
npx playwright install chromium
```

Run the test headlessly:

```sh
npm run test:e2e
```

Show the browser while it runs:

```sh
npm run test:e2e -- --headed
```

Step through the test with the Playwright Inspector:

```sh
npx playwright test --debug
```

The Playwright configuration starts `python3 -m http.server 8090 --directory Code` automatically. On failure, Playwright keeps a trace under `test-results/`.

## Run all Node tests

Run all unit and integration tests with:

```sh
node --test tests/*.test.cjs
```

Eight game scenarios in `tests/rehapiano-game.test.cjs` are currently marked `skip` with `TODO` in their names because their current expectations fail. They remain in the file for later repair; the test command reports them as skipped.

## GitHub Actions

`.github/workflows/tests.yml` runs on pushes and pull requests. Its `test` job runs the unit and integration commands above. Its separate `e2e` job installs Node.js dependencies and Chromium, then runs `npm run test:e2e`.

## Pre-commit checks

The repository's `.pre-commit-config.yaml` also runs the Node test suite and JavaScript syntax check, plus YAML/JSON, large-file, merge-conflict, secret, and Dockerfile checks. Run all configured hooks against every tracked file with:

```sh
pre-commit run --all-files
```
