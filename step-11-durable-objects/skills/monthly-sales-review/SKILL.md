---
name: monthly-sales-review
description: "Prepare a monthly sales review for a Stockroom company: pull the month's totals and orders, compare them with earlier months, and write a short narrative with recommendations."
---

# Monthly sales review

Use this when the user asks for a monthly sales review, a month-end summary,
or "how did we do this month".

1. **Get the totals.** Call `get_sales_summary` with `by: "month"`. The
   chart widget shows the bars; read the newest month and the months before
   it from the result.
2. **Get the month's orders.** Call `list_orders` with the date range of the
   month (the first and last day). Page through with the cursor while there
   is a `nextCursor`. The orders table widget shows them.
3. **Read the company's rules.** Call `get_company_settings` for the
   currency and fiscal year, and load the `company-playbook` skill if the
   user asks about targets, terms or approvals.
4. **Compare.** Put the month next to the previous month and the average of
   the earlier months. Say plainly whether it was up or down, and by how
   much.
5. **Explain with evidence.** Name the two or three orders or products that
   moved the number most, from the orders you listed.
6. **Write the summary.** At most three short paragraphs: what happened,
   why (from the orders), and what to do next. Recommend at most three
   actions, each tied to a number you saw.

Rules that always hold:

- Never invent a number. If a tool returns no rows, say the company has no
  sales in that month.
- Round money to whole units and name the currency from the settings.
- Keep the text next to the widgets short: the chart and the table are the
  evidence.
- Do not repeat every order in prose; the table already lists them.

See `references/review-template.md` for the shape of the final answer.
