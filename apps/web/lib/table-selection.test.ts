import { describe, expect, it } from "vitest";
import { formatTableSelectionContext, tableSelectionFingerprint, type TableSelectionContext } from "./table-selection";

describe("table selection context", () => {
	it("formats selected cells for chat context", () => {
		const selection: TableSelectionContext = {
			objectName: "people",
			kind: "cells",
			rowCount: 1,
			columnCount: 2,
			columns: ["Name", "Email"],
			cells: [
				{ rowIndex: 0, entryId: "p1", fieldName: "Name", value: "Ada" },
				{ rowIndex: 0, entryId: "p1", fieldName: "Email", value: "ada@example.com" },
			],
			updatedAt: 1,
		};

		expect(formatTableSelectionContext(selection)).toContain("[Selected table cells: people]");
		expect(formatTableSelectionContext(selection)).toContain("row 1 (p1), Email: ada@example.com");
	});

	it("lists every selected row id beyond the 10-row preview", () => {
		const rows = Array.from({ length: 53 }, (_, i) => ({
			rowIndex: i < 50 ? i : -1,
			entryId: `person-${i}`,
			values: (i < 50 ? { Name: `Person ${i}` } : {}) as Record<string, string>,
		}));
		const text = formatTableSelectionContext({
			objectName: "people",
			kind: "rows",
			rowCount: rows.length,
			columnCount: 1,
			columns: ["Name"],
			rows,
			updatedAt: 1,
		});
		expect(text).toContain("53 rows selected.");
		expect(text).toContain("- row 1 (person-0): Name: Person 0");
		expect(text).toContain("43 more selected rows (ids): person-10, person-11");
		for (let i = 0; i < 53; i++) expect(text).toContain(`person-${i}`);
	});

	it("fingerprints selection by contents, not timestamp", () => {
		const base: TableSelectionContext = {
			objectName: "company",
			kind: "rows",
			rowCount: 1,
			columnCount: 1,
			columns: ["Name"],
			rows: [{ rowIndex: 0, entryId: "c1", values: { Name: "Acme" } }],
			updatedAt: 1,
		};

		expect(tableSelectionFingerprint(base)).toBe(
			tableSelectionFingerprint({ ...base, updatedAt: 2 }),
		);
	});
});
