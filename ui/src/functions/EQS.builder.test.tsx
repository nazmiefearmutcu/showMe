/**
 * EQS visual builder: the sort control reports its key, picker notes say what the
 * last scan could report, the generated DSL is editable without being overwritten
 * silently, and a bad row is named.
 */
import { useState } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EQSCriteriaBuilder } from "./EQS.builder";
import { newCriterion, type Criterion, type FacetCoverage } from "@/lib/screener/criteria";

afterEach(() => {
  cleanup();
});

function Harness({
  initial,
  onUseDsl,
  facetCoverage,
  facets,
  onSortByChange,
}: {
  initial: Criterion[];
  onUseDsl: (dsl: string) => void;
  facetCoverage?: FacetCoverage;
  facets?: { country: string[]; exchange: string[]; sector: string[] };
  onSortByChange?: (key: string) => void;
}) {
  const [criteria, setCriteria] = useState<Criterion[]>(initial);
  return (
    <EQSCriteriaBuilder
      criteria={criteria}
      onChange={setCriteria}
      onUseDsl={onUseDsl}
      facets={facets}
      facetCoverage={facetCoverage}
      sortBy="market_cap_desc"
      onSortByChange={onSortByChange ?? (() => undefined)}
    />
  );
}

const sectorRow = () => newCriterion({ field: "sector", op: "=", value: "Technology" });

describe("EQSCriteriaBuilder — pickers", () => {
  it("asks for a screen before any scan has listed exchanges", () => {
    render(<Harness initial={[]} onUseDsl={vi.fn()} />);
    expect(screen.getByTestId("eqs-picker-note-exchange")).toHaveTextContent(
      "run a screen to list values",
    );
  });

  it("says how many scanned rows reported the exchange", () => {
    render(
      <Harness
        initial={[]}
        onUseDsl={vi.fn()}
        facets={{ country: ["US"], exchange: ["NASDAQ", "NYSE"], sector: [] }}
        facetCoverage={{
          country: { reported: 5, rows: 5 },
          exchange: { reported: 3, rows: 5 },
          sector: null,
        }}
      />,
    );
    expect(screen.getByTestId("eqs-picker-note-exchange")).toHaveTextContent(
      "3 of 5 rows report this field",
    );
    expect(screen.queryByTestId("eqs-picker-note-country")).toBeNull();
  });

  it("lists the scanned exchange values in the picker", () => {
    render(
      <Harness
        initial={[]}
        onUseDsl={vi.fn()}
        facets={{ country: [], exchange: ["NASDAQ", "NYSE"], sector: [] }}
        facetCoverage={{
          country: { reported: 0, rows: 2 },
          exchange: { reported: 2, rows: 2 },
          sector: null,
        }}
      />,
    );
    const picker = screen.getByRole("combobox", { name: "Exchange filter" });
    const options = within(picker)
      .getAllByRole("option")
      .map((o) => o.textContent);
    expect(options).toEqual(["Any exchange", "NASDAQ", "NYSE"]);
  });
});

describe("EQSCriteriaBuilder — sort", () => {
  it("reports the chosen sort key to the screener", () => {
    const onSortByChange = vi.fn();
    render(<Harness initial={[]} onUseDsl={vi.fn()} onSortByChange={onSortByChange} />);
    fireEvent.change(screen.getByRole("combobox", { name: "Sort scan results" }), {
      target: { value: "pe_asc" },
    });
    expect(onSortByChange).toHaveBeenCalledWith("pe_asc");
  });
});

describe("EQSCriteriaBuilder — generated DSL", () => {
  it("shows the DSL the rows compile to and sends it on Use in query", () => {
    const onUseDsl = vi.fn();
    render(<Harness initial={[sectorRow()]} onUseDsl={onUseDsl} />);
    const box = screen.getByLabelText("Generated DSL (editable)") as HTMLTextAreaElement;
    expect(box.value).toBe('sector = "Technology"');
    fireEvent.click(screen.getByRole("button", { name: "Use in query" }));
    expect(onUseDsl).toHaveBeenCalledWith('sector = "Technology"');
  });

  it("keeps a hand edit, flags it, and sends the edited text", () => {
    const onUseDsl = vi.fn();
    render(<Harness initial={[sectorRow()]} onUseDsl={onUseDsl} />);
    const box = screen.getByLabelText("Generated DSL (editable)") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '  sector = "Energy"  ' } });
    expect(screen.getByTestId("eqs-dsl-edited")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use in query" }));
    expect(onUseDsl).toHaveBeenCalledWith('sector = "Energy"');
  });

  it("puts the generated text back only when asked", () => {
    render(<Harness initial={[sectorRow()]} onUseDsl={vi.fn()} />);
    const box = screen.getByLabelText("Generated DSL (editable)") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "marketCap > 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Regenerate from rows" }));
    expect(box.value).toBe('sector = "Technology"');
    expect(screen.queryByTestId("eqs-dsl-edited")).toBeNull();
  });

  it("names the bad row when a criterion is invalid and cannot be used", () => {
    const bad = newCriterion({ field: "marketCap", op: ">", value: "lots" });
    render(<Harness initial={[bad]} onUseDsl={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Criterion 1:");
    expect(screen.getByRole("button", { name: "Use in query" })).toBeDisabled();
  });
});
