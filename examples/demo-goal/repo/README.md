# snoozly-weekly

Snoozly is a fictional sleep-tracking app. This repo will hold a small command-line tool that turns a CSV of its daily product metrics into a weekly summary in Markdown.

Goal: build `node src/weekly.mjs <input.csv> [--week-start monday|sunday]`, using Node built-ins only, with tests run by `node --test`.

`samples/metrics.csv` has five weeks of example data.
