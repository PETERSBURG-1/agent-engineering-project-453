import { products } from "./store.ts";

export function searchProducts(params: URLSearchParams) {
  const query = params.get("q");
  if (query === null) return [];
  return products().filter((product) => product.name.toLowerCase().includes(query.toLowerCase()));
}
