import Link from "next/link";

export default function NotFound() {
  return (
    <div className="stack" style={{ padding: "48px 0" }}>
      <h1>Page not found</h1>
      <p>There is nothing at this address.</p>
      <p>
        <Link href="/" className="btn btn-ghost">
          Back to the start page
        </Link>
      </p>
    </div>
  );
}
