import { useId } from "react";
import { Icon } from "./ui";

export function SearchForm({ value, onSearch, label = "Tìm vận đơn" }: { value: string; onSearch: (query: string) => void; label?: string }) {
  const id = useId();
  return <form className="list-search" role="search" aria-label={label} onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSearch(String(form.get("q") ?? "").trim());
  }}>
    <label htmlFor={id} className="sr-only">{label}</label>
    <input id={id} key={value} name="q" type="search" defaultValue={value} maxLength={100}
      placeholder="Mã vận đơn, tên hoặc số điện thoại người nhận"
      onChange={event => { if (!event.target.value && value) onSearch(""); }} />
    <button type="submit" className="secondary-button" aria-label="Thực hiện tìm kiếm"><Icon name="search" /><span>Tìm</span></button>
  </form>;
}
