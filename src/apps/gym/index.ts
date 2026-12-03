import { readFile } from "node:fs/promises";
import { HttpError, jsonBody, requireMethod, sendJson } from "../../http.ts";
import { brandHeaders } from "../../web/brand.ts";
import type { ConnectedApp, OpenApp } from "../app.ts";
import { GymInputError } from "./model.ts";
import { analyticsPage, phonePage } from "./page.ts";
import { openGymStore } from "./store.ts";
import { instructions, openGymTools } from "./tools.ts";

const assets = new Map(["phone.css", "phone.js", "view.js", "analytics.css", "analytics.js"]
  .map(name => ["/" + name, new URL(name, import.meta.url)]));

export const gymApp: ConnectedApp = {
  id: "gym",
  title: "Gym",
  instructions,
  open({ dataDir }): OpenApp {
    const store = openGymStore(dataDir);
    try {
      const { tools, close } = openGymTools(store);
      const reads = new Map<string, (params: URLSearchParams) => unknown>([
        ["/api/overview", () => store.overview()],
        ["/api/last", params => store.lastSession(params.get("exercise"))],
        ["/api/analytics/month", params => store.workoutDates(params.get("month"))],
        ["/api/analytics/day", params => store.workoutsOn(params.get("date"))],
        ["/api/analytics/exercises", () => store.exerciseNames()],
        ["/api/analytics/history", params => store.exerciseHistory(params.get("exercise"), params.get("today"))],
      ]);
      return {
        tools,
        web: new URL("./web.ts", import.meta.url),
        close() {
          try { close(); } finally { store.close(); }
        },
        async handle(req, res, path) {
          const page = path === "/" ? phonePage : path === "/analytics/" ? analyticsPage : undefined;
          const asset = assets.get(path);
          if (page || asset) {
            requireMethod(req, res, "GET");
            const body = page ?? await readFile(asset!);
            const type = page ? "text/html" : path.endsWith(".css") ? "text/css" : "text/javascript";
            res.writeHead(200, { "Content-Type": type + "; charset=utf-8", ...(page && brandHeaders) });
            res.end(body);
            return;
          }
          try {
            const read = reads.get(path);
            if (read) {
              requireMethod(req, res, "GET");
              const { searchParams } = new URL(req.url ?? "/", "http://localhost");
              sendJson(res, 200, read(searchParams));
              return;
            }
            const match = /^\/api\/workouts\/([^/]+)$/.exec(path);
            if (!match) throw new HttpError(404, "Gym page not found");
            requireMethod(req, res, "GET", "PUT", "DELETE");
            const id = match[1];
            if (req.method === "GET") {
              const workout = store.workout(id);
              if (!workout) throw new HttpError(404, "Workout not found. Reload Gym to refresh the list.");
              sendJson(res, 200, workout);
            } else if (req.method === "DELETE") {
              sendJson(res, 200, store.deleteWorkout(id));
            } else {
              const body = await jsonBody(req);
              if (body.id !== undefined && body.id !== id) throw new GymInputError("Workout ID must match the URL.");
              sendJson(res, 200, store.saveWorkout({ ...body, id }));
            }
          } catch (error) {
            if (error instanceof GymInputError) throw new HttpError(400, error.message);
            throw error;
          }
        },
      };
    } catch (error) {
      store.close();
      throw error;
    }
  },
};
