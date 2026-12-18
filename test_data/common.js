/* global print, ARGUMENTS, arango */
// these come from makedata.js / checkdata.js / cleardata.js:
/* global _, fs, enterprise, db, database, isCluster, progress, time, zeroPad */
// these are our state variables, we need to write them:
/* global tStart:true, timeLine:true */
//
const internal = require('internal');
const AsciiTable = require('ascii-table');
const arangodb = require("@arangodb");
const sleep = internal.sleep;
const ERRORS = arangodb.errors;
let rand = require("internal").rand;

function isCharDigit(n) {
  return !!n.trim() && n > -1;
}
let options = {};
let tStart = 0;
let timeLine = [];

function versionHas(attribute) {
  if (global.hasOwnProperty('ARANGODB_CLIENT_VERSION')) {
    return global.ARANGODB_CLIENT_VERSION(true)[attribute] === 'true';
  } else {
    return db._version(true)[attribute] === 'true';
  }
};

let isInstrumented = (versionHas('tsan') || versionHas('asan'));
// we may be in an instrumneted run, even if this verry launch has non instrumented binaries:
["TSAN_OPTIONS", "UBSAN_OPTIONS", "LSAN_OPTIONS", "ASAN_OPTIONS"].forEach(varname => {
  isInstrumented = isInstrumented || (process.env.hasOwnProperty(varname) && process.env[varname].length > 0);
});
function getValue(defVal) {
  if (isInstrumented) {
    return Math.trunc(defVal / 10);
  }
  else {
    return defVal;
  }
}

function progress(gaugeName) {
  if (gaugeName === undefined) {
    throw new Error("gauge name must be defined");
  }
  let now = time();
  let delta = now - tStart;
  timeLine.push(delta);
  if (options.progress) {
    if (options.printTimeMeasurement) {
      print(`# ${Date()} - ${gaugeName},${tStart},${delta}`);
    } else {
      print(`# ${Date()} - ${gaugeName}`);
    }
  }
  tStart = now;
}

function getShardCount(defaultShardCount) {
  if (options.singleShard) {
    return 1;
  }
  return defaultShardCount;
}

function getReplicationFactor(defaultReplicationFactor) {
  if (!isCluster && options.singleShard) {
    const leaderReplicationFactor = db._graphs.properties().replicationFactor;
    if (typeof leaderReplicationFactor === 'number') {
      return leaderReplicationFactor;
    }
  }
  if (defaultReplicationFactor > options.maxReplicationFactor) {
    return options.maxReplicationFactor;
  }
  if (defaultReplicationFactor < options.minReplicationFactor) {
    return options.minReplicationFactor;
  }
  return defaultReplicationFactor;
}

let bigDoc = '';
function writeGraphData(V, E, vertices, edges) {
  if (options.bigDoc && bigDoc === '') {
    for (let i = 0; i < 100000; i++) {
      bigDoc += "abcde" + i;
    }
  }
  let gcount = 0;

  while (gcount < options.dataMultiplier) {
    edges.forEach(edg => {
      edg._from = V.name() + '/' + edg._from.split('/')[1] + "" + gcount;
      edg._to = V.name() + '/' + edg._to.split('/')[1] + "" + gcount;
      if (options.bigDoc) {
        edg.bigDoc = bigDoc;
      }
    });
    let cVertices = _.clone(vertices);
    cVertices.forEach(vertex => {
      vertex['_key'] = vertex['_key'] + gcount;
    });
    V.insert(vertices);
    if (options.bigDoc) {
      print(".");
      let len = edges.length / 8;
      [0, 1, 2, 3, 4, 5, 6, 7].forEach(i => {
        E.insert(edges.slice(len * i, len * (i + 1)));
      });
    } else {
      E.insert(edges);
    }
    gcount += 1;
  }
}

function createSafe(name, fn1, fnErrorExists) {
  let countDbRetry = 0;
  while (countDbRetry < 50) {
    try {
      return fn1(name);
    } catch (x) {
      if (x.errorNum === ERRORS.ERROR_ARANGO_DUPLICATE_NAME.code) {
        console.error(`${db._name()}: ${name}: its already there? ${x.message} `);
        try {
          // make sure no local caches are there:
          db._flushCache();
          return fnErrorExists(name);
        } catch (x) {
          sleep(countDbRetry * 0.1);
          countDbRetry += 1;
          console.error(`${db._name()}: ${name}: isn't there anyways??? ${x.message} - ${x.stack}`);
        }
      } else {
        sleep(countDbRetry * 0.1);
        countDbRetry += 1;
        console.error(`${db._name()}: ${name}: ${x.message} - ${x.stack}`);
      }
    }
  }
  console.error(`${name}: finally giving up anyways.`);
  throw new Error(`${name} creation failed!`);
}

function createUseDatabaseSafe(databaseName, dbOptions) {
  if (options.forceOneShard) {
    dbOptions["sharding"] = "single";
  }
  return createSafe(databaseName,
    dbname => {
      db._useDatabase('_system');
      db._flushCache();
      db._createDatabase(dbname, dbOptions);
      db._useDatabase(dbname);
      return true;
    }, dbname => {
      throw new Error("Creation of database ${dbname} failed!");
    }
  );
}

function createCollectionSafe(name, DefaultNumShards, DefaultReplFactor, otherOptions = {}) {
  let defaultOptions = {
    numberOfShards: getShardCount(DefaultNumShards),
    replicationFactor: getReplicationFactor(DefaultReplFactor)
  };
  let options = { ...defaultOptions, ...otherOptions };
  return createSafe(name, colName => {
    return db._create(colName, options);
  }, colName => {
    return db._collection(colName);
  });
}

function createIndexSafe(options) {
  let opts = _.clone(options);
  delete opts.col;
  return createSafe(options.col.name(), colname => {
    options.col.ensureIndex(opts);
  }, colName => {
    return false; // well, its there?
  });
}

function runAqlQueryResultCount(query, expectLength) {
  let res = db._query(query.query, query.bindVars).toArray();
  if (res.length !== expectLength) {
    throw new Error(`AQL query: '${query.query}' '${JSON.stringify(query.bindVars)}' expecting ${expectLength} but got ${res.length} - ${JSON.stringify(res)}`);
  }
}

function runAqlQueryResultCountMinMax(query, expectMinLength, expectMaxLength) {
  let res = db._query(query.query, query.bindVars).toArray();
  if (res.length < expectMinLength || res.length > expectMaxLength) {
    throw new Error(`AQL query: '${query.query}' '${JSON.stringify(query.bindVars)}' expecting the result between '${expectMinLength}' and '${expectMaxLength}' but got ${res.length} - ${JSON.stringify(res)}`);
  }
}

function runAqlQueryResultCountMultiply(query, expectLength) {
  let res = db._query(query.query, query.bindVars).toArray();
  if (res.length !== expectLength * options.dataMultiplier) {
    throw new Error(`AQL query: '${query.query}' '${JSON.stringify(query.bindVars)}' expecting ${expectLength * options.dataMultiplier} but got ${res.length} - ${JSON.stringify(res)}`);
  }
}

function runAqlQueryResultCountMultiplyMinMax(query, expectMinLength, expectMaxLength) {
  let res = db._query(query.query, query.bindVars).toArray();
  if (res.length < expectMinLength * options.dataMultiplier || res.length > expectMaxLength * options.dataMultiplier) {
    throw new Error(`AQL query: '${query.query}' '${JSON.stringify(query.bindVars)}' expecting the result between '${expectMinLength * options.dataMultiplier}' and '${expectMaxLength * options.dataMultiplier}' but got ${res.length} - ${JSON.stringify(res)}`);
  }
}

function assertIndexCount(collection, expectCount) {
  let idx = collection.getIndexes();
  let actualCount = idx.length;

  if (actualCount !== expectCount) {
    throw new Error(`${Date()} Collection ${collection.name()} was expected to have ${expectCount} indexes, but has ${actualCount} - ${JSON.stringify(idx)}`);
  }
}

function assertIndexType(collection, offset, expectType) {
  let idx = collection.getIndexes();
  let actualType = idx[offset].type;
  if (actualType !== expectType) {
    throw new Error(`${Date()} Collection ${collection.name()} was expected to have an index of type "${expectType}", but has ${actualType} in ${offset} - ${JSON.stringify(idx)}`);
  }
}

function assertCollectionCount(collection, expectCount) {
  let actualCount = collection.count();
  if (actualCount !== expectCount) {
    if (isInstrumented && Math.trunc(expectCount / 10) === actualCount) {
      return;
    }
    throw new Error(`${Date()} Collection ${collection.name()} Count was expected to be ${expectCount} but is ${actualCount}`);
  }
}

function makeDataStateFile(database) {
  let tempPath = '/tmp';
  if (process.env.hasOwnProperty('TMPDIR') && (process.env.TMPDIR !== '')) {
    tempPath = process.env.TMPDIR;
  }
  let endpoint = '';
  try {
    endpoint = arango.getEndpoint();
  } catch (ex) { }
  const tag = `${database}_${endpoint}`.replace(/[^a-zA-Z0-9_.-]/g, '_');
  return fs.join(tempPath, `rta_makedata_state_${tag}.json`);
}

function writeMakeDataState(database, state) {
  const stateFile = makeDataStateFile(database);
  try {
    fs.write(stateFile, JSON.stringify({
      state: state,
      database: database,
      date: Date()
    }));
  } catch (ex) {
    print(`${Date()} failed to write the makedata state file ${stateFile}: ${ex}`);
  }
}

function removeMakeDataState(database) {
  const stateFile = makeDataStateFile(database);
  try {
    if (fs.exists(stateFile)) {
      fs.remove(stateFile);
    }
  } catch (ex) {
    print(`${Date()} failed to remove the makedata state file ${stateFile}: ${ex}`);
  }
}

function checkMakeDataCompleted(database) {
  const stateFile = makeDataStateFile(database);
  if (!fs.exists(stateFile)) {
    return;
  }
  let state;
  try {
    state = JSON.parse(fs.read(stateFile));
  } catch (ex) {
    print(`${Date()} ignoring the unreadable makedata state file ${stateFile}: ${ex}`);
    return;
  }
  if (!state.hasOwnProperty('state')) {
    return;
  }
  if (state.state !== "completed") {
    throw new Error(
      `makedata did not run to completion for '${database}' - it is '${state.state}' since ` +
      `${state.date}. Refusing to check data that was never created; fix the makedata ` +
      `failure first. (state file: ${stateFile})`);
  }
}

// internal.parseArgv() runs parseInt() on every numeric looking value, so
// '--test 100' arrives as a number (no .split()), '--test 020' as 20 which
// also matches 120_*, 620_*..., and a repeated option becomes an array.
// Recover the comma separated filter list verbatim from the command line.
function getFilterList(options, name) {
  let raw = [];
  if (typeof ARGUMENTS !== 'undefined') {
    for (let i = 0; i < ARGUMENTS.length; i++) {
      const arg = String(ARGUMENTS[i]);
      if (arg === `--${name}` && i + 1 < ARGUMENTS.length) {
        raw.push(String(ARGUMENTS[++i]));
      } else if (arg.startsWith(`--${name}=`)) {
        raw.push(arg.slice(name.length + 3));
      }
    }
  }
  if (raw.length === 0 && options.hasOwnProperty(name) && (typeof (options[name]) !== 'undefined')) {
    raw = Array.isArray(options[name]) ? options[name] : [options[name]];
  }
  let filters = [];
  raw.forEach(value => {
    String(value).split(',').forEach(flt => {
      if (flt !== '') {
        filters.push(flt);
      }
    });
  });
  return filters;
}

function scanMakeDataPaths(options, PWD, oldVersion, newVersion, wantFunctions, nameString, excludePreviouslyExecuted) {
  var EXECUTED_TEST_SUITES_FILE = "";
  var previously_executed_suites = [];
  if (excludePreviouslyExecuted) {
    EXECUTED_TEST_SUITES_FILE = fs.join(options.tempDataDir, "executed_test_suites.json");
    if (!fs.exists(options.tempDataDir)) {
      fs.makeDirectoryRecursive(options.tempDataDir);
    }

    try {
      previously_executed_suites = JSON.parse(fs.read(EXECUTED_TEST_SUITES_FILE));
    } catch (exception) { }
  }

  let tableColumnHeaders = [
    "DB", "loop", "finalize", "testname"
  ];
  let resultTable = new AsciiTable("");
  resultTable.setHeading(tableColumnHeaders);

  let fns = Array.from(wantFunctions, () => []);
  const FNChars = ['D', 'L', 'F'];
  let filters = getFilterList(options, 'test');
  let negFilters = getFilterList(options, 'skip');
  let testDir = fs.join(PWD, 'makedata_suites');
  let suites = _.filter(
    fs.list(testDir),
    function (p) {
      if (!isCharDigit(p.charAt(0))) {
        return false;
      }
      if (filters.length > 0) {
        let found = false;
        filters.forEach(flt => {
          if (p.search(flt) >= 0) {
            found = true;
          }
        });
        if (!found) {
          return false;
        }
      }
      if (negFilters.length > 0) {
        let found = false;
        negFilters.forEach(flt => {
          if (p.search(flt) >= 0) {
            found = true;
          }
        });
        if (found) {
          return false;
        }
      }
      return (p.substr(-3) === '.js');
    }).map(function (x) {
      return fs.join(fs.join(PWD, 'makedata_suites'), x);
    }).sort();
  let executed_suites = [];
  suites.forEach(suitePath => {
    let column = [];
    let supported = "";
    let unsupported = "";
    let pseg = suitePath.split(fs.pathSeparator);
    let suite_filename = pseg[pseg.length - 1];
    let suite = require("internal").load(suitePath);
    let numericId = suite_filename.slice(0,3);
    if (suite.isSupported(oldVersion, newVersion, options, enterprise, isCluster)) {
      let count = 0;
      wantFunctions.forEach(fn => {
        let char = '';
        if (wantFunctions[count] in suite) {
          supported += FNChars[count];
          if (!(previously_executed_suites.includes(suite_filename)) || !excludePreviouslyExecuted) {
            char = ' X';
            fns[count].push([numericId, suite[fn]]);
            executed_suites.push(suite_filename);
          } else {
            char = ' S';
            unsupported += " ";
          }
        } else {
          char = ' ';
          unsupported += " ";
        }
        column.push(char);
        count += 1;
      });
    } else {
      for (let i = 0; i < wantFunctions.length; i++) column.push(' ');
      supported = " ";
      unsupported = " ";
    }
    column.push(suite_filename);
    resultTable.addRow(column);
  });
  if (excludePreviouslyExecuted) {
    executed_suites.forEach(suite => { previously_executed_suites.push(suite); });
    fs.write(EXECUTED_TEST_SUITES_FILE, JSON.stringify(previously_executed_suites));
  }
  print(resultTable.toString());
  print(` in ${testDir}`);
  return fns;
}

function mainTestLoop(options, defaultDB, isCluster, enterprise, fns, endOfLoopFN) {
  let dbCount = options.countOffset;
  let totalCount = options.countOffset + options.numberOfDBs;
  let timetable = {};
  let setTimeTable = function (id, index, value) {
    if (!timetable.hasOwnProperty(id)) {
      timetable[id] = [0,0,0];
    }
    timetable[id][index] = value;
  };
  while (dbCount < totalCount) {
    tStart = time();
    timeLine = [tStart];
    let database = defaultDB;
    if (options.numberOfDBs + options.countOffset > 1) {
      let c = zeroPad(dbCount + options.countOffset);
      database = `${database}_${c}`;
    }
    fns[0].forEach(func => {
      db._useDatabase('_system');
      if (db._databases().includes(database)) {
        db._useDatabase(database);
      }
      let tInStart = time();
      func[1](options,
              isCluster,
              enterprise,
              database,
              dbCount,
              options.readOnly);
      setTimeTable(func[0], 0, time() - tInStart);
    });
    let loopCount = options.collectionCountOffset;
    while (loopCount < options.collectionMultiplier) {
      progress('inner Loop start');
      print(`inner Loop start ${loopCount} ${dbCount}`);
      fns[1].forEach(func => {
        db._useDatabase('_system');
        if (db._databases().includes(database)) {
          db._useDatabase(database);
        }
        let tInStart = time();
        func[1](options,
                isCluster,
                enterprise,
                dbCount,
                loopCount,
                options.readOnly);
        setTimeTable(func[0], 1, time() - tInStart);
      });

      progress('inner Loop End');
      loopCount++;
    }
    fns[2].forEach(func => {
      db._useDatabase('_system');
      if (db._databases().includes(database)) {
        db._useDatabase(database);
      }
      let tInStart = time();
      func[1](options,
              isCluster,
              enterprise,
              dbCount,
              options.readOnly);
      setTimeTable(func[0], 2, time() - tInStart);
    });
    progress('outer loop end');

    endOfLoopFN(database);
    if (options.printTimeTableMeasurement) {
      let tableColumnHeaders = [
        "testname", "DB", "loop", "finalize"
      ];
      let resultTable = new AsciiTable("");
      resultTable.setHeading(tableColumnHeaders);
      for (const [id, values] of Object.entries(timetable)) {
        resultTable.addRow([id,
                            `${values[0]}`.slice(0,6),
                            `${values[1]}`.slice(0,6),
                            `${values[2]}`.slice(0,6)]);
      }
      print(resultTable.toString());
    }
    if (options.printTimeMeasurement) {
      print(timeLine.join());
    }
    dbCount++;
  }
}

function getMetricValue(text, name) {
  let re = new RegExp("^" + name);
  let matches = text.split('\n').filter((line) => !line.match(/^#/)).filter((line) => line.match(re));
  if (!matches.length) {
    throw "Metric " + name + " not found";
  }
  return Number(matches[0].replace(/^.*{.*}([0-9. ]+)$/, "$1"));
}

function makeRandomString(l) {
  var r = rand();
  var d = rand();
  var s = "x";
  while (s.length < l) {
    s += r;
    r += d;
  }
  return s.slice(0, l);
};

function makeRandomNumber(low, high) {
  return (Math.abs(rand()) % (high - low)) + low;
};

function makeRandomTimeStamp() {
  return new Date(rand() * 1000).toISOString();
};

let rcount = 1; // for uniqueness
function resetRCount() { rcount = 1; }
function makeRandomDoc() {
  rcount += 1;
  let s = "";
  for (let i = 0; i < 10; ++i) {
    s += " " + makeRandomString(10);
  }
  return {
    Type: makeRandomNumber(1000, 65535),
    TypeVec: [
      makeRandomNumber(1000, 65535),
      makeRandomNumber(1000, 65535),
      makeRandomNumber(1000, 65535),
      makeRandomNumber(1000, 65535),
      makeRandomNumber(1000, 65535),
    ],
    ID: makeRandomString(40),
    OptOut: rand() > 0 ? 1 : 0,
    Source: makeRandomString(14),
    dateLast: makeRandomTimeStamp(),
    a: "id" + rcount,
    b: makeRandomString(20),
    c: makeRandomString(40),
    text: s,
    position: {
      type: "Point",
      coordinates: [makeRandomNumber(0, 3600) / 10.0,
      makeRandomNumber(-899, 899) / 10.0]
    }
  };
};

function writeData(coll, n) {
  let wcount = 0;
  while (wcount < options.dataMultiplier) {
    let l = [];
    let times = [];

    for (let i = 0; i < n; ++i) {
      l.push(makeRandomDoc());
      if (l.length % 1000 === 0 || i === n - 1) {
        print("%");
        let t = time();
        coll.insert(l);
        let t2 = time();
        l = [];
        // print(i+1, t2-t);
        times.push(t2 - t);
      }
    }
    // Timings, if ever needed:
    // times = times.sort(function(a, b) { return a-b; });
    // print(" Median:", times[Math.floor(times.length / 2)], "\n",
    //       "90%ile:", times[Math.floor(times.length * 0.90)], "\n",
    //       "99%ile:", times[Math.floor(times.length * 0.99)], "\n",
    //       "min   :", times[0], "\n",
    //       "max   :", times[times.length-1]);
    wcount += 1;
  }
};

// Waits until every vector index on the collection reports trainingState
// "ready". Training runs asynchronously in a cluster and its completion is
// published to the agency only on the next maintenance report, so the index is
// briefly not-ready after creation. We poll and print on every iteration: the
// print keeps the test harness's no-output watchdog (progressive timeout) alive
// during the otherwise-silent wait. Use a plain print rather than progress() so
// the keep-alive works regardless of the --progress option.
function waitForVectorIndexTrained(collection, timeoutSec) {
  if (timeoutSec === undefined) {
    // Generous cap: the build itself is fast, but on slow/instrumented builds
    // the deferred training and its agency propagation can take a while. Stays
    // under the checkdata deadline so a genuine hang still fails with this
    // message rather than the harness's opaque deadline kill.
    timeoutSec = 600;
  }
  for (let i = 0; i < timeoutSec; i++) {
    let vectorIndexes = collection.getIndexes().filter(idx => idx.type === "vector");
    if (vectorIndexes.length > 0 &&
        vectorIndexes.every(idx => idx.trainingState === "ready")) {
      return;
    }
    print(`# ${Date()} - waiting for vector index on ${collection.name()} to be trained: ${i}s`);
    sleep(1);
  }
  throw new Error(`Vector index on ${collection.name()} did not become trained within ${timeoutSec}s`);
}

exports.waitForVectorIndexTrained = waitForVectorIndexTrained;
exports.assertCollectionCount = assertCollectionCount;
exports.assertIndexType = assertIndexType;
exports.assertIndexCount = assertIndexCount;
exports.makeRandomString = makeRandomString;
exports.makeRandomNumber = makeRandomNumber;
exports.makeRandomTimeStamp = makeRandomTimeStamp;
exports.makeRandomDoc = makeRandomDoc;
exports.resetRCount = resetRCount;
exports.writeData = writeData;
exports.scanMakeDataPaths = scanMakeDataPaths;
exports.writeMakeDataState = writeMakeDataState;
exports.removeMakeDataState = removeMakeDataState;
exports.checkMakeDataCompleted = checkMakeDataCompleted;
exports.mainTestLoop = mainTestLoop;
exports.getMetricValue = getMetricValue;
exports.createSafe = createSafe;
exports.versionHas = versionHas;
exports.progress = progress;
exports.getValue = getValue;
exports.getShardCount = getShardCount;
exports.getReplicationFactor = getReplicationFactor;
exports.writeGraphData = writeGraphData;
exports.createUseDatabaseSafe = createUseDatabaseSafe;
exports.createCollectionSafe = createCollectionSafe;
exports.createIndexSafe = createIndexSafe;
exports.runAqlQueryResultCount = runAqlQueryResultCount;
exports.runAqlQueryResultCountMultiply = runAqlQueryResultCountMultiply;
exports.runAqlQueryResultCountMinMax = runAqlQueryResultCountMinMax;
exports.runAqlQueryResultCountMultiplyMinMax = runAqlQueryResultCountMultiplyMinMax;
exports.setOptions = function (opts) { options = opts; };
exports.isInstrumented = isInstrumented;
Object.defineProperty(exports, 'options', { get: () => options });
