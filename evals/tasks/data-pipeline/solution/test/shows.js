import { parseCsv } from "../src/csv.js";
import { readShows } from "../src/shows.js";

export const shows = readShows(parseCsv('code,title,also_known_as\nHAML,Hamlet,HAMLET 2026\nMICE,"Mice, Men & Marigolds",\n'));
