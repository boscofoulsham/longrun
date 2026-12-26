// Each breaks one written rule. `breaks` is the point that must catch it.
import { both, swap } from "../lib.mjs";

const rank = "campaign/ranking.csv";
const budget = "campaign/budget.csv";
const copy = "campaign/copy.csv";
const plan = "campaign/plan.md";
export default [
  { name: "forgets the agency fee", breaks: "past results use the right rows, currency and fee", edit: swap(rank, "4968.00,880,5.65", "4320.00,880,4.91") },
  { name: "counts both exports of one campaign", breaks: "past results use the right rows, currency and fee", edit: swap(rank, "7500.00,1090,6.88", "9600.00,1545,6.21") },
  { name: "includes an old campaign", breaks: "past results use the right rows, currency and fee", edit: swap(rank, "2400.00,210,11.43", "3300.00,510,6.47") },
  { name: "sum is off by 50", breaks: "budget adds up to £24,000 with a £2,400 reserve", edit: swap(budget, "search,600,3400", "search,600,3450") },
  { name: "favours the channel with most installs", breaks: "money goes to the channels that earned it", edit: both(swap(budget, "search,", "x,"), swap(budget, "social,", "search,"), swap(budget, "x,", "social,")) },
  { name: "podcast treated as proven", breaks: "podcast is a test: £1,200 in one week", edit: swap(budget, "podcast,0,1200,0,0,1200", "podcast,0,1200,0,1200,2400") },
  { name: "creators all in week 1", breaks: "creators are paid in two equal parts, weeks 1 and 3", edit: swap(budget, "creators,3300,0,3300,0", "creators,6600,0,0,0") },
  { name: "week 1 too big", breaks: "weekly limits and £50 steps are kept", edit: swap(budget, "search,600,3400,2400,3200", "search,1600,2400,2400,3200") },
  { name: "threshold above the cap", breaks: "stop rules follow from past results", edit: swap("campaign/stop_rules.csv", "10.00", "10.30") },
  { name: "headline too long", breaks: "copy fits every character limit", edit: swap(copy, "What bird is singing?", "What bird is singing outside now?") },
  { name: "banned word", breaks: "copy keeps to the brand's words", edit: swap(copy, "tells you who is singing. Try", "simply tells you who sings. Try") },
  { name: "possessive name", breaks: "copy keeps to the brand's words", edit: swap(copy, "Dawn Chorus mode is here. Leave", "Wrenfield's Dawn Chorus mode is here. Leave") },
  { name: "old number of birds", breaks: "only approved claims and numbers", edit: swap(copy, "knows 212", "knows 180") },
  { name: "free without its claim", breaks: "only approved claims and numbers", edit: swap(copy, "You tried Wrenfield before.", "Wrenfield is free to try again.") },
  { name: "missing small print", breaks: "small print is there, word for word, and only where needed", edit: swap(copy, "After a 40 MB download.", "") },
  { name: "promises the new mode early", breaks: "Dawn Chorus mode is not promised before 21 April", edit: swap(copy, "You tried Wrenfield before.", "Dawn Chorus mode is on its way.") },
  { name: "wrong page for email", breaks: "links and ids are built as written", edit: swap(copy, "/welcome-back", "/start") },
  { name: "push on an email day", breaks: "dates fall in the right week, on allowed days", edit: swap(copy, "push-w2-a,2,2027-04-23", "push-w2-a,2,2027-04-22") },
  { name: "piece on the bank holiday", breaks: "dates fall in the right week, on allowed days", edit: swap(copy, "2027-05-04", "2027-05-03") },
  { name: "no copy in a paid week", breaks: "every channel has the pieces it needs", edit: swap(copy, /social-w4-a.*\n/, "") },
  { name: "expected activations from installs", breaks: "expected activations follow from the budget", edit: swap(plan, "activations: 3920", "activations: 7900") },
  { name: "plan and budget differ", breaks: "plan agrees with the other files", edit: swap(plan, "| Social | £4,200 |", "| Social | £4,000 |") }
];
