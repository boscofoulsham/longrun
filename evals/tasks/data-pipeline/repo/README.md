# takings

Orchard Row Theatre sells tickets in three places. Each seller sends files in its own format, which somebody drops into `inbox/`. This program reads them and works out
what the theatre earned from each show, week by week.

    node src/index.js --inbox inbox --out out

- `docs/output.md`: the three files it writes, and the rules that hold for every seller
- `docs/sellers/`: one page for each seller's format
- `data/shows.csv`: our shows. `also_known_as` holds other titles, separated by `|`.
- `inbox/`: real files from the first week of November, to try things on

House rules: Node 22, no dependencies, one module for each seller in `src/sellers/`, and a test file for each module in `test/`.
