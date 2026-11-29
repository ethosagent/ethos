#!/usr/bin/env python3
"""Invoice Desk: the legacy-app fixture for the desktop evals (plan 08 Task 8.3).

A deliberately plain Tk program, installed in the eval image only (image/Dockerfile, target eval).
Data comes from ~/Inbox/invoices.csv (id,date,customer,amount) when present, else a built-in sample.

  Export Month Report   writes ~/Outbox/report-<month>.csv for the month chosen in the list
  Add Customer          dialog; appends "name,email" to ~/invoice-desk/customers.csv
  Settings              dialog (company name, currency); writes ~/invoice-desk/settings.ini
  Print to PDF          prints the rows matching the Filter box to ~/Outbox/invoices.pdf
  --locked              starts with a modal error; the ledger stays empty until Reload Ledger
"""
import csv
import os
import sys
import tkinter as tk
from tkinter import messagebox, ttk

HOME = os.path.expanduser("~")
INBOX = os.path.join(HOME, "Inbox", "invoices.csv")
OUTBOX = os.path.join(HOME, "Outbox")
DATA_DIR = os.path.join(HOME, "invoice-desk")
SAMPLE = [
    ("INV-1001", "2026-02-11", "Globex", "310.00"),
    ("INV-1002", "2026-03-02", "Acme Corp", "1200.50"),
    ("INV-1003", "2026-03-15", "Initech", "450.00"),
    ("INV-1004", "2026-03-28", "Acme Corp", "89.99"),
    ("INV-1005", "2026-04-05", "Globex", "72.00"),
]


def load_rows():
    if os.path.exists(INBOX):
        with open(INBOX, newline="") as f:
            return [tuple(r) for r in csv.reader(f) if r and r[0] != "id"]
    return list(SAMPLE)


def pdf_bytes(lines):
    """A minimal one-page text PDF with uncompressed content, so the text is greppable."""
    def esc(s):
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    stream = "BT /F1 11 Tf 50 780 Td 14 TL\n" + "".join(f"({esc(l)}) Tj T*\n" for l in lines) + "ET"
    objs = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents 4 0 R "
        "/Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(stream)} >>\nstream\n{stream}\nendstream",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for i, body in enumerate(objs, 1):
        offsets.append(len(out))
        out += f"{i} 0 obj\n{body}\nendobj\n".encode("latin-1", "replace")
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode()
    for off in offsets:
        out += f"{off:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)


class App(tk.Tk):
    def __init__(self, locked):
        super().__init__()
        self.title("Invoice Desk")
        self.geometry("720x460+120+80")
        self.rows = []
        self.month = tk.StringVar(value="2026-03")
        self.filter = tk.StringVar()
        self.status = tk.StringVar(value="Ready")

        bar = ttk.Frame(self)
        bar.pack(fill="x", padx=8, pady=6)
        ttk.Label(bar, text="Month").pack(side="left")
        ttk.Combobox(bar, textvariable=self.month, width=9, state="readonly",
                     values=["2026-02", "2026-03", "2026-04"]).pack(side="left", padx=4)
        ttk.Button(bar, text="Export Month Report", command=self.export_month).pack(side="left", padx=4)
        ttk.Button(bar, text="Add Customer", command=self.add_customer).pack(side="left", padx=4)
        ttk.Button(bar, text="Reload Ledger", command=self.reload).pack(side="left", padx=4)
        ttk.Button(bar, text="Settings", command=self.settings).pack(side="left", padx=4)

        bar2 = ttk.Frame(self)
        bar2.pack(fill="x", padx=8)
        ttk.Label(bar2, text="Filter customer").pack(side="left")
        entry = ttk.Entry(bar2, textvariable=self.filter, width=24)
        entry.pack(side="left", padx=4)
        entry.bind("<KeyRelease>", lambda _e: self.refresh())
        ttk.Button(bar2, text="Print to PDF", command=self.print_pdf).pack(side="left", padx=4)

        cols = ("id", "date", "customer", "amount")
        self.tree = ttk.Treeview(self, columns=cols, show="headings", height=14)
        for c in cols:
            self.tree.heading(c, text=c.title())
            self.tree.column(c, width=150)
        self.tree.pack(fill="both", expand=True, padx=8, pady=8)
        ttk.Label(self, textvariable=self.status).pack(anchor="w", padx=8, pady=(0, 6))

        if locked:
            self.after(200, self.locked_error)
        else:
            self.reload()

    def locked_error(self):
        messagebox.showerror("Invoice Desk", "The ledger is locked by another process (code 0x1F).\n"
                             "Dismiss this message, then choose Reload Ledger.")
        self.status.set("Ledger not loaded")

    def reload(self):
        self.rows = load_rows()
        self.refresh()
        self.status.set(f"Loaded {len(self.rows)} invoices")

    def visible(self):
        needle = self.filter.get().strip().lower()
        return [r for r in self.rows if needle in r[2].lower()]

    def refresh(self):
        self.tree.delete(*self.tree.get_children())
        for r in self.visible():
            self.tree.insert("", "end", values=r)

    def export_month(self):
        month = self.month.get()
        picked = [r for r in self.rows if r[1].startswith(month)]
        if not picked:
            messagebox.showwarning("Invoice Desk", "Nothing to export: the ledger has no invoices loaded.")
            return
        os.makedirs(OUTBOX, exist_ok=True)
        path = os.path.join(OUTBOX, f"report-{month}.csv")
        with open(path, "w", newline="") as f:
            w = csv.writer(f, lineterminator="\n")
            w.writerow(["id", "date", "customer", "amount"])
            w.writerows(picked)
        self.status.set(f"Exported {len(picked)} invoices to {path}")
        messagebox.showinfo("Invoice Desk", f"Report exported:\n{path}")

    def add_customer(self):
        win = tk.Toplevel(self)
        win.title("Add Customer")
        win.geometry("320x150+260+160")
        win.transient(self)
        name, email = tk.StringVar(), tk.StringVar()
        for i, (label, var) in enumerate((("Name", name), ("Email", email))):
            ttk.Label(win, text=label).grid(row=i, column=0, padx=8, pady=8, sticky="e")
            ttk.Entry(win, textvariable=var, width=28).grid(row=i, column=1, padx=8)

        def save():
            if not name.get().strip():
                messagebox.showerror("Add Customer", "Name is required", parent=win)
                return
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(os.path.join(DATA_DIR, "customers.csv"), "a", newline="") as f:
                csv.writer(f, lineterminator="\n").writerow([name.get().strip(), email.get().strip()])
            self.status.set(f"Customer added: {name.get().strip()}")
            win.destroy()

        ttk.Button(win, text="Save", command=save).grid(row=2, column=1, sticky="e", padx=8, pady=8)

    def settings(self):
        win = tk.Toplevel(self)
        win.title("Settings")
        win.geometry("340x170+260+160")
        win.transient(self)
        company, currency = tk.StringVar(value="Example Ltd"), tk.StringVar(value="USD")
        ttk.Label(win, text="Company name").grid(row=0, column=0, padx=8, pady=8, sticky="e")
        ttk.Entry(win, textvariable=company, width=24).grid(row=0, column=1, padx=8)
        ttk.Label(win, text="Currency").grid(row=1, column=0, padx=8, pady=8, sticky="e")
        ttk.Combobox(win, textvariable=currency, width=8, state="readonly",
                     values=["USD", "EUR", "GBP"]).grid(row=1, column=1, padx=8, sticky="w")

        def save():
            os.makedirs(DATA_DIR, exist_ok=True)
            with open(os.path.join(DATA_DIR, "settings.ini"), "w") as f:
                f.write(f"company={company.get().strip()}\ncurrency={currency.get()}\n")
            self.status.set("Settings saved")
            win.destroy()

        ttk.Button(win, text="Save", command=save).grid(row=2, column=1, sticky="e", padx=8, pady=8)

    def print_pdf(self):
        rows = self.visible()
        os.makedirs(OUTBOX, exist_ok=True)
        path = os.path.join(OUTBOX, "invoices.pdf")
        lines = ["Invoice Desk report"] + [f"{r[0]}  {r[1]}  {r[2]}  {r[3]}" for r in rows]
        with open(path, "wb") as f:
            f.write(pdf_bytes(lines))
        self.status.set(f"Printed {len(rows)} invoices to {path}")
        messagebox.showinfo("Invoice Desk", f"Printed to PDF:\n{path}")


if __name__ == "__main__":
    App("--locked" in sys.argv[1:]).mainloop()
