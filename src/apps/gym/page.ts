import { brandStylePath } from "../../web/brand.ts";
import { durationUnits, loadUnits, maxAmount, maxExercise, maxReps, maxSets } from "./model.ts";

const options = (units: readonly string[]) => units.map(unit => `<option>${unit}</option>`).join("");

function gymHeader(current: "log" | "analytics") {
  return `<header class="masthead">
    <div class="header-inner gym-header">
      <h1 class="product-name">Gym</h1>
      <nav class="gym-nav" aria-label="Gym navigation">
        <a href="/apps/gym/"${current === "log" ? ' aria-current="page"' : ""}>Log workout</a>
        <a href="/apps/gym/analytics/"${current === "analytics" ? ' aria-current="page"' : ""}>Analytics</a>
        <a id="chat-link" href="/" hidden>Back to chat</a>
      </nav>
    </div>
  </header>`;
}

export const phonePage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gym · aipatty</title>
  <link rel="stylesheet" href="${brandStylePath}">
  <link rel="stylesheet" href="/apps/gym/phone.css">
  <script type="module" src="/apps/gym/phone.js"></script>
</head>
<body>
  ${gymHeader("log")}
  <main>
    <p id="overview-warning" class="banner" role="status" hidden></p>
    <section class="suggestion" aria-labelledby="suggestion-heading">
      <h2 id="suggestion-heading">Suggested workout</h2>
      <p id="suggestion-note">Loading…</p>
      <ol id="suggestion-sets" class="gym-set-list" role="list" hidden></ol>
      <button id="start-suggestion" type="button" hidden>Start from this</button>
    </section>
    <section class="workout" aria-labelledby="workout-heading">
      <h2 id="workout-heading">Workouts</h2>
      <fieldset id="workout-editor" aria-labelledby="workout-heading" disabled>
        <label>Workout date <input id="workout-date" type="date" required></label>
        <div class="gym-exercise-picker">
          <label>Filter exercises <input id="exercise-filter" type="search" autocomplete="off" aria-controls="exercise"></label>
          <div class="gym-exercise-choice">
            <label>Exercise <select id="exercise"></select></label>
            <button id="add-exercise" type="button" aria-label="Add new exercise">Add new</button>
          </div>
          <p id="exercise-matches" role="status"></p>
        </div>
        <div id="last-session" aria-live="polite" hidden></div>
        <form id="set-form" data-max-sets="${maxSets}" novalidate>
          <div class="gym-set-inputs">
            <label>Duration <input id="duration" type="number" inputmode="numeric" min="1" max="${maxReps}" data-max-count="${maxReps}" data-max-measurement="${maxAmount}" aria-describedby="measurement-replacement" required></label>
            <label>Duration unit <select id="duration-unit">${options(durationUnits)}</select></label>
            <label>Weight (optional) <input id="load" type="number" inputmode="decimal" min="0" max="${maxAmount}" step="any" aria-describedby="measurement-replacement"></label>
            <label>Weight unit <select id="load-unit">${options(loadUnits)}</select></label>
          </div>
          <p id="measurement-replacement" class="gym-sr-only" role="status"></p>
          <div id="historical-reps" hidden>
            <label>Additional recorded reps <input id="extra-reps" type="number" inputmode="numeric" min="1" max="${maxReps}"></label>
          </div>
          <div class="gym-set-actions">
            <button id="add-set" class="primary" type="submit">Add set</button>
            <button id="cancel-set-edit" type="button" hidden>Cancel set edit</button>
            <button id="save-workout" class="primary" type="button">Save workout</button>
          </div>
        </form>
        <ol id="draft-sets" class="gym-set-list" role="list" aria-label="Workout sets"></ol>
        <div class="gym-actions"><button id="reset-workout" type="button" hidden>Discard draft</button></div>
      </fieldset>
      <p id="status" role="status"></p>
      <p id="draft-warning" class="banner" role="status" hidden></p>
      <dialog id="new-exercise" aria-labelledby="new-exercise-heading">
        <h3 id="new-exercise-heading">Add new exercise</h3>
        <form id="new-exercise-form">
          <label>Exercise name <input id="new-exercise-name" maxlength="${maxExercise}" required autofocus></label>
          <div class="gym-actions"><button id="confirm-exercise" type="submit">Use exercise</button><button id="cancel-exercise" type="button">Cancel</button></div>
        </form>
      </dialog>
    </section>
    <section class="recent" aria-labelledby="recent-heading">
      <h2 id="recent-heading">Recent workouts</h2>
      <div id="recent-workouts">Loading…</div>
    </section>
  </main>
</body>
</html>`;

export const analyticsPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Gym Analytics · aipatty</title>
  <link rel="stylesheet" href="${brandStylePath}">
  <link rel="stylesheet" href="/apps/gym/phone.css">
  <link rel="stylesheet" href="/apps/gym/analytics.css">
  <script type="module" src="/apps/gym/analytics.js"></script>
</head>
<body>
  ${gymHeader("analytics")}
  <main class="analytics">
    <section class="calendar" aria-labelledby="calendar-heading">
      <h2 id="calendar-heading">Workout calendar</h2>
      <div class="month-nav">
        <button id="previous-month" type="button" aria-label="Previous month" disabled>←</button>
        <h3 id="calendar-month" aria-live="polite"></h3>
        <button id="next-month" type="button" aria-label="Next month" disabled>→</button>
      </div>
      <div class="calendar-grid weekdays" aria-hidden="true">
        <span>Mon</span><span>Tue</span><span>Wed</span><span>Thu</span><span>Fri</span><span>Sat</span><span>Sun</span>
      </div>
      <div id="calendar-days" class="calendar-grid" role="group" aria-labelledby="calendar-month" aria-describedby="calendar-keys"></div>
      <p class="gym-sr-only" id="calendar-keys">Use the arrow keys to select another date in this month.</p>
      <p class="calendar-legend">✓ Workout logged</p>
      <p class="analytics-status" id="calendar-status" role="status">Loading calendar…</p>
      <div class="day-workouts">
        <h3 id="selected-date">Selected date</h3>
        <p class="analytics-status" id="day-status" role="status">Loading workouts…</p>
        <div id="day-workouts"></div>
      </div>
    </section>
    <section class="history" aria-labelledby="history-heading">
      <h2 id="history-heading">Exercise history</h2>
      <label>Exercise <select id="history-exercise" disabled></select></label>
      <div id="history-controls" class="history-controls" hidden>
        <div class="metric-buttons" role="group" aria-label="Chart metric" aria-describedby="metric-help">
          <button id="history-weight" type="button" aria-pressed="true">Weight</button>
          <button id="history-volume" type="button" aria-pressed="false">Volume</button>
        </div>
        <label>Load unit <select id="history-unit" aria-describedby="metric-help"></select></label>
      </div>
      <p id="metric-help" class="analytics-hint" hidden>Weight is the heaviest load per day. Volume totals load × whole reps, excluding time and distance sets. Units are never combined.</p>
      <p class="analytics-status" id="history-status" role="status">Loading exercises…</p>
      <div id="history-chart"></div>
      <div class="estimate">
        <h3>Estimated 1RM · past 30 days</h3>
        <p id="history-estimate" role="status">Loading estimate…</p>
        <p class="analytics-hint">Epley estimate from a single weighted rep set, not a tested max. A recorded single uses its actual load.</p>
      </div>
    </section>
  </main>
</body>
</html>`;
