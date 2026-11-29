ALTER TABLE vexel.price_policies ADD COLUMN max_spread_ticks integer
  CHECK(max_spread_ticks BETWEEN spread_ticks AND 1000000);
