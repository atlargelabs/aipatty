import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { durationUnits, exerciseName, loadUnits, readDate, readId, readMonth, readSuggestion, readWorkout, type GymSet, type Suggestion, type Workout } from "./model.ts";

const recentLimit = 20;
const schema = `
  CREATE TABLE IF NOT EXISTS workouts (
    id TEXT PRIMARY KEY NOT NULL,
    date TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS workouts_date ON workouts(date DESC);
  CREATE TABLE IF NOT EXISTS suggestion (
    created TEXT NOT NULL,
    note TEXT NOT NULL,
    sets TEXT NOT NULL,
    CHECK (rowid = 1)
  ) STRICT;
`;

const sqlUnits = (units: readonly string[]) => units.map(unit => "'" + unit + "'").join(", ");
const setsTable = (table: "sets" | "sets_new") => `
  CREATE TABLE ${table} (
    workout_id TEXT NOT NULL REFERENCES workouts(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    exercise TEXT NOT NULL COLLATE NOCASE,
    duration REAL NOT NULL CHECK (duration > 0),
    duration_unit TEXT NOT NULL CHECK (duration_unit IN (${sqlUnits(durationUnits)})),
    load REAL CHECK (load >= 0),
    load_unit TEXT CHECK (load_unit IN (${sqlUnits(loadUnits)})),
    extra_reps INTEGER,
    CHECK ((load IS NULL) = (load_unit IS NULL)),
    PRIMARY KEY (workout_id, position)
  ) STRICT;
`;
const setFields = "exercise, duration, duration_unit AS durationUnit, load, load_unit AS loadUnit, extra_reps AS extraReps";

type LegacySet = { exercise: string; reps?: number | null; amount: number; unit: "kg" | "lb" | "sec" | "min" };
type LoadUnit = typeof loadUnits[number];
type HistoryRow = { date: string; duration: number; durationUnit: GymSet["durationUnit"]; load: number; unit: LoadUnit };
type History = {
  unit: LoadUnit;
  points: { date: string; weight: number; volume: number | null }[];
  estimate: { value: number; date: string; load: number; reps: number } | null;
};
// Rank the recorded decimal loads as exact Epley numerators over 30. For example, 16.4 × 30
// must tie 12 × (30 + 11) without confusing binary floating-point noise with a better set.
function estimateScore(load: number, reps: number) {
  const [decimal, exponent = "0"] = String(load).split("e");
  const [whole, fraction = ""] = decimal.split(".");
  return {
    digits: BigInt(whole + fraction) * BigInt(reps === 1 ? 30 : 30 + reps),
    power: Number(exponent) - fraction.length,
  };
}
function compareScores(a: ReturnType<typeof estimateScore>, b: ReturnType<typeof estimateScore>) {
  const power = Math.min(a.power, b.power);
  return a.digits * 10n ** BigInt(a.power - power) - b.digits * 10n ** BigInt(b.power - power);
}

function migrateSets(db: DatabaseSync) {
  const columns = db.prepare("PRAGMA table_info(sets)").all();
  if (!columns.length) db.exec(setsTable("sets"));
  if (!columns.some(column => column.name === "reps")) return;

  // A v1 amount is either weight or time, never both. Keep missing weights NULL and keep explicit zero weights.
  db.exec("BEGIN");
  try {
    db.exec(setsTable("sets_new") + `
      INSERT INTO sets_new (workout_id, position, exercise, duration, duration_unit, load, load_unit, extra_reps)
      SELECT workout_id, position, exercise,
        CASE WHEN unit IN ('kg', 'lb') THEN reps ELSE amount END,
        CASE WHEN unit IN ('kg', 'lb') THEN 'reps' ELSE unit END,
        CASE WHEN unit IN ('kg', 'lb') THEN amount END,
        CASE WHEN unit IN ('kg', 'lb') THEN unit END,
        CASE WHEN unit IN ('sec', 'min') THEN reps END
      FROM sets;
      DROP TABLE sets;
      ALTER TABLE sets_new RENAME TO sets;
    `);
    const row = db.prepare("SELECT sets FROM suggestion").get() as { sets: string } | undefined;
    if (row) {
      const sets = (JSON.parse(row.sets) as LegacySet[]).map(({ exercise, reps, amount, unit }) =>
        unit === "kg" || unit === "lb"
          ? { exercise, duration: reps, durationUnit: "reps", load: amount, loadUnit: unit, extraReps: null }
          : { exercise, duration: amount, durationUnit: unit, load: null, loadUnit: null, extraReps: reps ?? null });
      db.prepare("UPDATE suggestion SET sets = ?").run(JSON.stringify(sets));
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function openGymStore(dataDir: string) {
  const path = join(dataDir, "gym.sqlite");
  const db = new DatabaseSync(path);
  try {
    db.exec(schema);
    migrateSets(db);
    db.exec("CREATE INDEX IF NOT EXISTS sets_exercise ON sets(exercise)");
    const putWorkout = db.prepare(`
      INSERT INTO workouts(id, date) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET date = excluded.date
    `);
    const putSet = db.prepare(`INSERT INTO sets(workout_id, position, exercise, duration, duration_unit, load, load_unit, extra_reps)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const clearSets = db.prepare("DELETE FROM sets WHERE workout_id = ?");
    const deleteWorkout = db.prepare("DELETE FROM workouts WHERE id = ?");
    const getWorkout = db.prepare("SELECT id, date FROM workouts WHERE id = ?");
    const getSets = db.prepare(`SELECT ${setFields} FROM sets WHERE workout_id = ? ORDER BY position`);
    const recent = db.prepare("SELECT id, date FROM workouts ORDER BY date DESC, rowid DESC LIMIT ?");
    const monthDates = db.prepare("SELECT DISTINCT date FROM workouts WHERE date BETWEEN ? AND ? ORDER BY date");
    const dayWorkouts = db.prepare("SELECT id, date FROM workouts WHERE date = ? ORDER BY rowid DESC");
    const exercises = db.prepare("SELECT DISTINCT exercise FROM sets ORDER BY exercise");
    const exerciseNames = () => exercises.all().map(row => row.exercise as string);
    const exerciseLoads = db.prepare(`
      SELECT w.date, s.duration, s.duration_unit AS durationUnit, s.load, s.load_unit AS unit
      FROM sets s JOIN workouts w ON w.id = s.workout_id
      WHERE s.exercise = ? AND s.load > 0
      ORDER BY w.date, w.rowid, s.position
    `);
    const lastWorkout = db.prepare(`
      SELECT id, date FROM workouts WHERE id IN (SELECT workout_id FROM sets WHERE exercise = ?)
      ORDER BY date DESC, rowid DESC LIMIT 1
    `);
    const lastSets = db.prepare(`
      SELECT ${setFields} FROM sets WHERE workout_id = ? AND exercise = ? ORDER BY position
    `);
    const getSuggestion = db.prepare("SELECT created, note, sets FROM suggestion");
    const putSuggestion = db.prepare("INSERT OR REPLACE INTO suggestion(rowid, created, note, sets) VALUES (1, ?, ?, ?)");
    const clearSuggestion = db.prepare("DELETE FROM suggestion");

    type WorkoutRow = Omit<Workout, "sets">;
    const withSets = ({ id, date }: WorkoutRow): Workout => ({ id, date, sets: getSets.all(id) as GymSet[] });

    return {
      path,
      overview() {
        const row = getSuggestion.get() as (Omit<Suggestion, "sets"> & { sets: string }) | undefined;
        return {
          workouts: (recent.all(recentLimit) as WorkoutRow[]).map(withSets),
          exercises: exerciseNames(),
          suggestion: row ? { ...row, sets: JSON.parse(row.sets) as GymSet[] } : null,
        };
      },
      workoutDates(input: unknown) {
        const month = readMonth(input);
        return monthDates.all(month + "-01", month + "-31").map(row => row.date as string);
      },
      workoutsOn(input: unknown) {
        return (dayWorkouts.all(readDate(input)) as WorkoutRow[]).map(withSets);
      },
      exerciseNames,
      exerciseHistory(input: unknown, anchor: unknown) {
        const name = exerciseName(input);
        const today = readDate(anchor);
        // Work in UTC only as a date-only coordinate; today comes from the browser's local calendar.
        const start = new Date(today + "T00:00:00Z");
        start.setUTCDate(start.getUTCDate() - 29);
        const firstDate = start.toISOString().slice(0, 10);
        const units = new Map<LoadUnit, History>();
        for (const { date, duration: reps, durationUnit, load, unit } of exerciseLoads.iterate(name) as Iterable<HistoryRow>) {
          let series = units.get(unit);
          if (!series) units.set(unit, series = { unit, points: [], estimate: null });
          let point = series.points.at(-1);
          if (point?.date !== date) series.points.push(point = { date, weight: load, volume: null });
          point.weight = Math.max(point.weight, load);
          if (durationUnit !== "reps" || !Number.isInteger(reps) || reps <= 0) continue;
          point.volume = (point.volume ?? 0) + load * reps;
          if (date < firstDate || date > today) continue;
          const best = series.estimate;
          if (best) {
            const preference = compareScores(estimateScore(load, reps), estimateScore(best.load, best.reps));
            // Prefer the more recent date on an exact tie, then the first recorded set on that date.
            if (preference < 0n || (preference === 0n && date <= best.date)) continue;
          }
          series.estimate = { value: reps === 1 ? load : load * (1 + reps / 30), date, load, reps };
        }
        return loadUnits.flatMap(unit => units.get(unit) ?? []);
      },
      lastSession(input: unknown) {
        const exercise = exerciseName(input);
        const row = lastWorkout.get(exercise) as WorkoutRow | undefined;
        return row ? { date: row.date, sets: lastSets.all(row.id, exercise) as GymSet[] } : null;
      },
      workout(input: unknown): Workout | undefined {
        const row = getWorkout.get(readId(input)) as WorkoutRow | undefined;
        return row && withSets(row);
      },
      saveWorkout(input: unknown): Workout {
        const workout = readWorkout(input);
        const { id, date, sets } = workout;
        db.exec("BEGIN");
        try {
          putWorkout.run(id, date);
          clearSets.run(id);
          sets.forEach(({ exercise, duration, durationUnit, load, loadUnit, extraReps }, position) => {
            putSet.run(id, position, exercise, duration, durationUnit, load, loadUnit, extraReps);
          });
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
        return workout;
      },
      deleteWorkout(input: unknown) {
        const id = readId(input);
        return { id, deleted: deleteWorkout.run(id).changes !== 0 };
      },
      saveSuggestion(input: unknown, now = new Date()): Suggestion | null {
        const { note, sets } = readSuggestion(input);
        if (!sets.length) {
          clearSuggestion.run();
          return null;
        }
        const created = now.toISOString().slice(0, 10);
        putSuggestion.run(created, note, JSON.stringify(sets));
        return { created, note, sets };
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export type GymStore = ReturnType<typeof openGymStore>;
