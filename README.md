# Random Tangram Generator

Tangram is an old Chinese dissection puzzle. Seven puzzle pieces, called tans,
have to be placed within a given shape in a way such that the entire shape is covered.
This application randomly generates a large number of such shapes, orders them
according to an interestingness measure and then displays a number of top candidates.
It is then possible to chose one of the shapes and attempt to solve it. This choice
and game statistics are communicated to a server.

# File contents

## RehaPiano controls

### Difficulty and Only motion

Use the controls above the board to choose how many pieces remain to place:

* **Easy:** 3 movable pieces; the other 4 are already placed and locked.
* **Medium:** 5 movable pieces; the other 2 are already placed and locked.
* **Hard:** all 7 pieces, matching the original game. This is the default.

The complete target silhouette stays the same at every difficulty. Preplaced
pieces cannot be moved or rotated with the mouse, touch, keyboard or glove.
Glove selection skips locked pieces; the flip button is hidden when the
parallelogram is locked. Manual hints cover only the movable pieces.

**Only motion** works with every difficulty. It shows all seven target-piece
outlines immediately, with matching colors and numbers on the movable pieces.
The selected piece's target is highlighted. These guides do not count as manual
hints, and the Hint button is disabled while they are shown.

Changing difficulty or Only motion restarts the same puzzle and resets its
timer, action counts and manual hints. Reset keeps both settings and restores
the preplaced pieces and motion guides.

### Movement score

After solving the puzzle, **Movement score** appears below the board with a
0–100 index for the glove used and the number of assessed movements. If both
hands were used, each receives its own score. Higher means closer to the usual
movements in the calibration recordings; this is an experimental index.

The score uses raw gyroscope/ADC measurements captured during the current game,
after calibration. At least three usable grip movements are needed. Mouse-only
play, stationary input and insufficient recordings produce an explanatory
message instead of a numeric score. Showing **Solution** does not award a score.
Reset, a new puzzle or a difficulty/mode change clears the previous result.

Calculation runs in the browser with `motionScore.js` and `motionWeights.json`;
no additional server is required. The numerical implementation is checked
against the offline Python model. Export updated inference weights after refitting:

```sh
# From bio_inf:
python3 rehapiano/console/weights_analysis/export_browser_model.py
python3 rehapiano/console/weights_analysis/verify_browser_score.py
```

The left-hand model was trained on Easy; the right-hand model on Easy and
Medium. Other difficulties and movements outside the calibration range are
marked as approximate in the result.

### Playing with the glove

Текущая версия использует курсор: наклон перемещает указатель, удержание пяти
пальцев захватывает фигуру под ним, а гироскоп плавно поворачивает выбранную
фигуру. Подробное описание управления, калибровки, endpoint и данных датчиков:
[README_REHAPIANO.md](README_REHAPIANO.md).

Serve the `Code` directory over HTTP (the generator uses a Web Worker):

```sh
python3 -m http.server 8090 --directory Code
```

Open `http://localhost:8090`. Start the RehaPiano streamer separately; the default
sensor endpoint is `ws://127.0.0.1:5555/ws`. Edit `Code/configuration.json` to change
the WebSocket URL, finger thresholds and sensitivity, or default hand. On a remote computer,
`127.0.0.1` refers to the computer running the browser. An HTTPS page needs a secure
`wss://` endpoint.

Adjust `REHAPIANO_MOVEMENT_RANGE` in `Code/.env` and reload the page to change
how much hand tilt is needed to move the cursor and drag pieces. `1` keeps the
current range, `1.5` requires more movement, and `0.5` requires less movement.
The value must be a finite number greater than zero; invalid or missing values
fall back to `1`. Both quaternion and Euler sensor input use this setting.
`Code/.env` contains public browser settings and is served with the game.

The controls are ported from `rehapiano-game/src/utils/imuController.ts` and the
existing-piece controls in `src/components/PentominoGame.tsx`, with Tangram's
45-degree rotations and polygon snapping:

* Choose Left or Right, hold your hand in its neutral position and squeeze all
  five fingers for 1.3 seconds to calibrate. Release before playing.
* Tilt the hand with fingers released to move the cursor without moving pieces.
  Small tilts use a continuous noise-suppression curve, so crossing the noise
  threshold does not jump the cursor. Fractional coordinates are preserved.
  The cursor is a white ring with a crosshair; its outline turns orange while
  all five fingers are pressed. It appears in the puzzle after calibration.
  Gravity-aligned quaternion input uses its horizontal direction directly for
  both hands and converts vertical input to the board's downward Y axis for
  both hands. The legacy Euler fallback mirrors X for the right glove and Y
  for the left glove.
  Point at a piece and hold all five fingers for more than 200 ms to grab it,
  then tilt to drag it. Release to snap it in place. A grip starting on empty
  space does not grab a piece later in the same hold: release and squeeze again.
  The hit test uses the cursor position at the start of the squeeze, preserves
  the grab offset, and selects the topmost polygon if pieces overlap.
* Point at a piece and hold all five fingers for more than 200 ms to select it.
  The selected piece has a dark blue outline. Short squeezes do not change the selection.
* While holding all five fingers, wrist rotation (gyro Z) smoothly turns the
  piece in either direction. To distinguish a turn from ordinary dragging,
  Z speed must reach 20 degrees/second and exceed the combined X/Y speed by
  a factor of 1.5 for 80 ms in the same direction. Weaker Z noise does not block
  dragging. Both the cursor and the piece's center stay fixed while confirming
  a turn, rotating and settling, including near the board edge. Once confirmed,
  rotation integrates angular velocity with an 8 degrees/second dead zone.
  These thresholds are adjustable in `Code/configuration.json` using
  `ROTATION_START_DPS`, `ROTATION_STOP_DPS`, `ROTATION_CONFIRM_MS` and `ROTATION_DOMINANCE`.
  A 700 ms pause smoothly settles the rotation to
  the nearest 45 degrees; turning again continues from that angle within the
  same drag. Dragging resumes from the current hand position without a jump
  after settling. Release to settle and place the piece.
  A deliberate wrist bend toward or away from you flips the selected
  parallelogram with a 450 ms mirror animation. The gesture accumulates at least
  70 degrees around `(gyroY - gyroX) / sqrt(2)`, above 50 degrees/second, and
  must dominate the other axes. Brief spikes do not flip a piece, and the return
  movement does not undo a flip. Flips have an 800 ms cooldown; dragging stays
  available. Other pieces cannot be flipped.
* Hold **R** to rotate the selected piece clockwise or **E** counterclockwise.
  Release to smoothly settle to the nearest 45 degrees. A short tap (under
  150 ms) turns one 45-degree step. These rotation controls are ported from
  `rehapiano-game-improve` and work without a sensor connection.
* Changing hands or reconnecting requires calibration again. Missing samples
  stop a move after two seconds; the connection automatically retries every two
  seconds. Mouse and touch controls remain available without the sensor.

Quaternion cursor control keeps its axes fixed when the glove is turned like a
phone between portrait, either landscape orientation, and upside down. At
calibration, `gravX/Y/Z` establish the vertical direction in the neutral palm
plane. The palm normal is then projected into that fixed frame, so turning the
glove does not swap horizontal and vertical cursor movement or dragging. There
is no need to recalibrate just for such a turn. Missing/invalid gravity falls
back to gravity derived from the quaternion. If the palm is nearly parallel to
the floor at calibration, its vertical projection is ambiguous and the original
deterministic axes are used. Euler-only input keeps its existing mapping.

The protocol is JSON `{kind: "sample", adc: [...], imu: {...}}`: five finger
channels are `adc[1..5]`, gyroscope values already arrive in degrees/second
(no further division by 16), Euler input keeps the existing factor of 16,
and quaternion fields are `quatW`, `quatX`, `quatY`, `quatZ`. Optional gravity
fields are `gravX`, `gravY`, `gravZ`; only their direction is used. Finger pressure uses
the original thresholds: absolute raw value above 2000 OR value / 128 above 12.
Adjust `TENSOMETER_SENSITIVITY` in `Code/configuration.json` to change how much
pressure is needed: `2` halves both thresholds, while `0.5` doubles them. The
default `1` keeps the original thresholds. Reload the page after editing.
Euler-only sensors are supported with neutral pitch/roll calibration.

Run the sensor-input regression tests with `node --test tests/*.test.cjs`.

See [Testing](docs/testing.md) for the unit, integration, and browser E2E test setup.

Run the browser-level RehaPiano test with `npm ci`, `npx playwright install chromium`,
then `npm run test:e2e`. It streams fixture sensor readings through a local WebSocket,
checks calibration and cursor-driven piece movement, and does not require a glove.

### Run the game and RehaPiano streamer with Docker Compose

From this repository root, run:

```sh
docker compose up -d --build
```

Open `http://localhost:8080`. Compose starts the game and streamer, publishing
the streamer's WebSocket on port 5555. It uses the `test-latest` streamer image,
matching the RehaPiano test stack. The streamer container accesses host devices
through `/dev`, and its recordings persist in the `streamer-recordings` Docker
volume.

Override published ports with `GAME_PORT` and `STREAMER_BIND_PORT`. If the
streamer port changes, update `WEBSOCKET_URL` in `Code/configuration.json` too.
The WebSocket URL is used by the browser, so `127.0.0.1` refers to the computer
running that browser. Stop both services with `docker compose down`.

The main integration files are `Code/rehapiano.js` (connection, cursor, geometry
and animations), `Code/rehapianoInput.js` (grips and gestures), and
`Code/imuController.js` (orientation mapping and filtering).

The following describes which files contain which functionality and which measures
have to be taken for running the application (this applies to server-side parts
that work with additional frameworks).

## Generator

#### `index.html, style.css`
These two files define the basic structure and design of the web page displaying
the application. Almost all elements are already defined here, but some elements
are hidden when entering the site and some do not have any content, but will be
filled during the run of the application. This includes all paragraphs, all buttons
 and all inline SVGs that will be displayed at different stages of application.

#### `script.js, loading.js`
`script.js` contains the `window.onload`-function which initializes all variables
used during the run of the application, starts the generation process and adds
event listeners to all buttons. All interaction within the application is
defined and handled in this file. This includes:
* event listeners for all buttons (for regenerating tangrams, resetting a game,
showing a hint, showing the solution, flipping the parallelogram, ...)
* functions for changing the content of already defined HTML-elements (showing and
hiding elements as well as filling them with content depending on the state of the
application, e.g. adding the svg version of the top 6 tangrams to the respective
already defined `<svg>`-tags, once the generating process has finished)
* functions for reacting to mouse and touch input within the game area (these are
mostly event listeners attached to individual tans or the entire game area)
* functions containing the game logic, which includes checking if the tangram
has been solved, snapping once an action has been performed and displaying the current
action (translation or rotation) as well as displaying solution and hints if the
user clicks the respective button
* functions to start and stop the watch

`loading.js` contains the functions to create and update (thus fill
 according to the progress of the generation) the loading screen

#### `directions.js, exampleTangrams.js`
`directions.js` contains the pre-computation of direction vectors for the vertices
of the individual tans and points within the tans (from a specific anchor vertex)
for each possible orientation as well as direction vectors for all segments (thus
extending the directions for vertices to include direction vectors starting from
the other points as well) and direction vectors used when flipping the parallelogram
(specifying how the anchor has to be moved). These can then later accessed by e.g.
 `Direction[tantype][orientation][id]`.

`exampleTangrams.js` contains some example tangrams (a square, a swan, a cat, a
mountain, ... ) that have been used in the beginning stages of the project and
for testing. Additionally, the positions for the tans that have to be moved within
the game are defined here. This means that the variable `gameOutline` is set here.

#### `intadjoinsqrt2.js`
Contains a wrapper class for numbers in the ring of integers adjoined square root of 2
including functions for:
* basic arithmetic: addition, subtraction, multiplication and division of two numbers,
scaling, negation and computation of the absolute value of one number
* conversion to a floating point number
* comparison of two numbers: general compare function (returning -1, 0 or 1),
equality check, comparison to zero, and function for checking if two numbers have
the same sign
* min and max operations for two given numbers

#### `point.js`
Contains a wrapper class for a point defined by an x- and a y-coordinate
(both being numbers in the ring of integers adjoined square root of 2) including
functions for:
* computation of combinations of two points (add, subtract, middle)
* computation of properties of one (length, angle) or two points (distance, angle to
another point)
* comparison of two points according to their coordinates (both equality and general
comparison are provided as well as comparison function for both comparing by x-coordinate
and then y-coordinate first as well as the other way around)
* checking if a point if equal to (0,0), checking if one point/vector is a multiple of
a given other one and checking if points lie within a given range of each other
* transformation of a point (scaling, rotation, translation)
* computation of dot product and determinant of two points
* getting the floating point value of the coordinates

Additionally, some functions related to multiple points can be found here. These
are the computation of the relative orientation of three points and a function that
checks if a given array contains two given points both more than once (needed for
filtering segments).

#### `lineSegment.js`
Contains a wrapper class for a line segment defined by two end points, which are
sorted when creating the line segment, (so that the first point is always the one
with lower x and lower y values) including functions for:
* computation of properties (length, direction, angle to another segment)
* comparison of line segments according to their end points
* intersection tests for two line segments and containment test for a segment
and a point
* splitting one line segment according to a given array of split points

#### `tan.js`
Contains a wrapper class for an individual tan, defined by its type (0 for large
triangles, 1 for the medium triangle, ...), a point defining the anchor position
and an orientation. Functions defined here are used for getting the points, segments
or the area of the tan.

Additionally, some functions based on multiple tans (but not necessarily a whole
tangram) and an outline are defined here:
* computation of the outline of multiple tans and all related functions like computation
 of all segments and points involved or finding the segment with maximum or minimum angle
 with respect to a given segment
* computation of the bounding box of multiple tans based on either points or outline
* containment test for a point within an outline (can also be a tan defined by its
points)
* computation of the area of an outline

#### `tangram.js`
Contains a wrapper class for a tangram defined by an array of individual tans.
Additionally, the tangram contains its outline and an evaluation object.
The file also includes functions for:
* computing the center of a tangram and centering the tangram in the drawing area
* creating SVG-elements for the outline and individual tans and attaching them to a
given element
* comparing tangrams according to their evaluation value

#### `evaluation.js`
Contains a wrapper class for all properties of a tangram, most of which are computed
based on the outline of a tangram. Additionally, a function for computing the
convex hull of a tangram can be found here, as it is only needed for the evaluation
properties. The function `getValue(mode)` (called on a `Evaluation` object of a
tangram) returns a value used for sorting, with modes 0 through 5 sorting according to
different properties. If another value is given, no sorting will be applied (as
all tangrams have an evaluation value of 0).

#### `generator.js`
Contains a function to generate a given number of tangrams which calls one of two
functions that will generate one tangram. This script is passed to a web worker,
created in the main script, and therefore runs independently of the remaining
code. This file thus contains some commands not present in other JavaScript
files (like `importScripts(...)`). Integrating the file in a HTML-document within
a `<script>`-tag will lead to an error. Apart from the functions to generate a given
number of tangrams, functions used within the generating process are found here.
This includes functions for determining an overlap between already placed tans and a new
tan as well as the computation, normalization and sampling for a probability
distribution. The parameters used during generation (maximum range and weight for
orientations where edges of the new tan are aligned) are set here as well.

#### `serverCommunication.js`
Contains two functions that create a JSON Object that is to be send to the server
(one for sending the choice of a tangram and one for sending statistics once a
 tangram has been solved) and functions for creating a `XMLHttpRequest` and actually
 sending the JSON Object to the Server. In the current state the server-address is set
 to an [OpenShift](https://www.openshift.com)-address, where the server-side part of
 this project is hosted.

#### `helpers.js`
Contains some helper functions that are continuously used throughout the whole
application
 * functions to convert angles from radians to degrees and back as well as clipping
 to the interval [0;360[ for angles given in degrees
 * functions to test two floating point numbers for equality (or inequality)
 * functions operating on arrays that shuffle a given array, eliminate all duplicates,
 determine if two arrays have the same content and count the number of unique elements

## Server

`server.js` defines the server-side part of this project, a web server receiving
JSON objects (by HTTP POST requests) and writing them to a database.
This part uses [Node.js](https://nodejs.org) and [MongoDb](https://www.mongodb.org),
which have to be installed if the server is run locally. The file is configured so
that is uses OpenShift values, if they are defined, but defaults to a `localhost`
environment if not. The database contains different collections defined for
saving game stats and choices within generator and evaluation (see below). Which
database a received JSON object is written into depends on the type within the
objects. The type is just used for this decision and subsequently deleted from
the object and therefore not saved.

`server.js` requires the `mongodb` module, which has to be added using
```javascript
npm install
```
if the server is to be tested locally. This will install the necessary dependencies
listed in `package.json`.

## Evaluation (Application)

#### `eval.html, evalstyle.css, evaluation.js`
These three files define an additional page used for collecting some data. The
structure of the page and content of the script are very similar to the page for
the generator. However, no game play is possible here. Instead the user is asked
to choose the most interesting tangram out of six for ten times and his/her choice
is then send to the server. For the first choice, the tangrams are always the
same (the ones defined as `interesting0`, `interesting1`, ... in `exampleTangrams.js`).
For the other 9 choices the tangrams are generated randomly. For the second, third,
fourth and fifth choice, the presented tangrams have certain properties (a
convex percentage larger than 0.6, contain a hole with an area smaller than 50,
contain a hanging piece and have a shortest edge with length smaller than 4), for
all choices, the tangrams are completely random.

## Evaluation (Data Extraction)

`getData.js` defines a locally running Node.js application that takes the data
collected with both the evaluation and the generated (contained in a local MongoDB
database) and computes the evaluation properties of the tangrams saved there, as
well as in same cases, a rank for each property and saves this information to
file. The rank specifies in which place the chosen tangram out of the six presented ones
would have ended up in if sorted according to that property. When analyzing the
data from the evaluation only the number of times a tangram has been chosen is
computed for the first choice. For all other choices, the rank is computed and the
tangram properties are added to a file containing all properties.
This requires for the database to be exported in Openshift/RockMongo and then to
be imported on the local machine by using
```javascript
load(file)
```
(where `file` is the filename of the exported `.js`-File) in a `mongo` shell environment,
as well as having both Node.js and MongoDB installed.

