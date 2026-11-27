"use client";

import { useState, type FormEvent } from "react";
import { Button } from "./button";
import { Panel, type Screen } from "./primitives";

export function PreviewForm({ fields, label = "Review details" }: { fields: NonNullable<Screen["fields"]>; label?: string }) {
  const [reviewed, setReviewed] = useState(false);

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setReviewed(true);
  }

  return <Panel className="preview-form"><form className="stack" onSubmit={review} onChange={() => setReviewed(false)}>
    <p className="fine">Use fictional information in this demo.</p>
    {fields.map(({ label: name, kind }) => <label className="field" key={name}>{name}
      {kind === "textarea" ? <textarea required maxLength={1000} rows={4} /> :
        <input required type={kind === "email" ? "email" : kind === "amount" ? "text" : "text"} inputMode={kind === "amount" ? "decimal" : undefined} pattern={kind === "amount" ? "[0-9]+([.][0-9]{1,2})?" : undefined} title={kind === "amount" ? "Enter a decimal amount with up to two decimal places" : undefined} autoComplete="off" maxLength={150} />}
    </label>)}
    <Button type="submit">{label}</Button>
    <p role="status" className="fine">{reviewed ? "Details reviewed locally. Nothing was sent or saved." : ""}</p>
  </form></Panel>;
}
