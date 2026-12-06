/** The notes under a suite row: facts that do not stop it loading, one dim line each. */
export function SuiteNotes({ notes }: { notes?: readonly string[] | undefined }) {
  return (
    <>
      {notes?.map((n) => (
        <div key={n} className="eval-suite-dim">
          {n}
        </div>
      ))}
    </>
  );
}
