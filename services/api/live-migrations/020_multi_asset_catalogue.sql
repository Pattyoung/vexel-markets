CREATE TABLE vexel_live.catalogue_metadata (
  instrument_id uuid PRIMARY KEY REFERENCES vexel_live.instruments,
  display_name text NOT NULL,
  category text NOT NULL CHECK(category IN ('forex_major','forex_minor','forex_exotic','metals','energies','indices','stocks','crypto')),
  underlying text NOT NULL
);
REVOKE ALL ON vexel_live.catalogue_metadata FROM PUBLIC;
CREATE TRIGGER immutable_catalogue_metadata BEFORE UPDATE OR DELETE OR TRUNCATE ON vexel_live.catalogue_metadata
  FOR EACH STATEMENT EXECUTE FUNCTION vexel_live.prevent_environment_change();

-- Discovery identities only. This migration grants no pricing, specification, or order authority.
WITH candidates(symbol,display_name,asset_class,category,underlying) AS (VALUES
  ('EURUSD','Euro / US Dollar','forex','forex_major','EUR/USD spot'),
  ('GBPUSD','British Pound / US Dollar','forex','forex_major','GBP/USD spot'),
  ('USDJPY','US Dollar / Japanese Yen','forex','forex_major','USD/JPY spot'),
  ('USDCHF','US Dollar / Swiss Franc','forex','forex_major','USD/CHF spot'),
  ('AUDUSD','Australian Dollar / US Dollar','forex','forex_major','AUD/USD spot'),
  ('USDCAD','US Dollar / Canadian Dollar','forex','forex_major','USD/CAD spot'),
  ('NZDUSD','New Zealand Dollar / US Dollar','forex','forex_major','NZD/USD spot'),
  ('EURGBP','Euro / British Pound','forex','forex_minor','EUR/GBP spot'),
  ('EURJPY','Euro / Japanese Yen','forex','forex_minor','EUR/JPY spot'),
  ('GBPJPY','British Pound / Japanese Yen','forex','forex_minor','GBP/JPY spot'),
  ('AUDJPY','Australian Dollar / Japanese Yen','forex','forex_minor','AUD/JPY spot'),
  ('USDZAR','US Dollar / South African Rand','forex','forex_exotic','USD/ZAR spot'),
  ('USDMXN','US Dollar / Mexican Peso','forex','forex_exotic','USD/MXN spot'),
  ('USDTRY','US Dollar / Turkish Lira','forex','forex_exotic','USD/TRY spot'),
  ('XAUUSD','Gold / US Dollar','metals','metals','Gold'),
  ('XAGUSD','Silver / US Dollar','metals','metals','Silver'),
  ('XPTUSD','Platinum / US Dollar','metals','metals','Platinum'),
  ('XPDUSD','Palladium / US Dollar','metals','metals','Palladium'),
  ('WTI','WTI Crude Oil','energies','energies','West Texas Intermediate crude oil'),
  ('BRENT','Brent Crude Oil','energies','energies','Brent crude oil'),
  ('NATGAS','Natural Gas','energies','energies','Henry Hub natural gas'),
  ('SPX','S&P 500','indices','indices','S&P 500 Index'),
  ('NDX','Nasdaq 100','indices','indices','Nasdaq-100 Index'),
  ('FTSE100','FTSE 100','indices','indices','FTSE 100 Index'),
  ('NIKKEI225','Nikkei 225','indices','indices','Nikkei Stock Average'),
  ('AAPL','Apple Inc.','stocks','stocks','NASDAQ AAPL'),
  ('MSFT','Microsoft Corporation','stocks','stocks','NASDAQ MSFT'),
  ('NVDA','NVIDIA Corporation','stocks','stocks','NASDAQ NVDA'),
  ('SAP','SAP SE','stocks','stocks','Xetra SAP'),
  ('BTCUSD','Bitcoin / US Dollar','crypto','crypto','BTC/USD spot'),
  ('ETHUSD','Ether / US Dollar','crypto','crypto','ETH/USD spot'),
  ('SOLUSD','Solana / US Dollar','crypto','crypto','SOL/USD spot')
), inserted AS (
  INSERT INTO vexel_live.instruments(id,symbol,asset_class)
    SELECT gen_random_uuid(),symbol,asset_class FROM candidates ON CONFLICT(symbol) DO NOTHING
    RETURNING id,symbol,asset_class
), instruments AS (
  SELECT * FROM inserted UNION ALL SELECT i.* FROM vexel_live.instruments i JOIN candidates c USING(symbol)
)
INSERT INTO vexel_live.catalogue_metadata
SELECT i.id,c.display_name,c.category,c.underlying FROM instruments i JOIN candidates c USING(symbol,asset_class);

CREATE VIEW vexel_live.catalogue_instruments AS
SELECT i.*,coalesce(m.display_name,i.symbol) AS display_name,coalesce(m.category,i.asset_class) AS category,m.underlying
FROM vexel_live.instruments i LEFT JOIN vexel_live.catalogue_metadata m ON m.instrument_id=i.id;
REVOKE ALL ON vexel_live.catalogue_instruments FROM PUBLIC;

CREATE FUNCTION vexel_live.contract_multiplier(spec jsonb) RETURNS numeric LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN spec->>'method'='linear' AND spec->>'contractSize' ~ '^[0-9]{1,16}(\.[0-9]{1,8})?$'
    THEN nullif((spec->>'contractSize')::numeric,0)
    WHEN spec->>'method'='tick_value_v1'
      AND spec->>'priceMultiplier' ~ '^[0-9]{1,16}(\.[0-9]{1,8})?$'
      AND spec->>'tickValue' ~ '^[0-9]{1,16}(\.[0-9]{1,8})?$'
      AND spec->'pricing'->>'tick' ~ '^[0-9]{1,16}(\.[0-9]{1,8})?$'
    THEN CASE WHEN (spec->>'tickValue')::numeric>0 AND
      (spec->>'priceMultiplier')::numeric*(spec->'pricing'->>'tick')::numeric=(spec->>'tickValue')::numeric
    THEN (spec->>'priceMultiplier')::numeric END
  END
$$;

CREATE FUNCTION vexel_live.staged_quote_matches(spec jsonb,ref_bid numeric,ref_ask numeric,bid numeric,ask numeric)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  WITH terms AS (
    SELECT (spec->'pricing'->>'tick')::numeric AS tick,(spec->'pricing'->>'spreadTicks')::numeric AS floor_ticks,
      (spec->'pricing'->>'maxSpreadTicks')::numeric AS ceiling_ticks
  ), sizes AS (
    SELECT tick,tick*greatest(floor_ticks,least(ceiling_ticks,ceil((ref_ask-ref_bid)/nullif(tick,0)))) AS width
    FROM terms WHERE tick>0 AND floor_ticks>0 AND ceiling_ticks>=floor_ticks
  )
  SELECT coalesce((SELECT bid=div(ref_bid+ref_ask-width,2*tick)*tick AND ask=bid+width
    AND ref_bid>0 AND ref_ask>=ref_bid FROM sizes),false)
$$;

CREATE FUNCTION vexel_live.instrument_session(spec jsonb,as_of timestamptz) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce(as_of>=(spec->>'sessionFrom')::timestamptz AND as_of<(spec->>'sessionTo')::timestamptz
    AND (NOT spec ? 'marketWindows' OR EXISTS (
      SELECT 1 FROM jsonb_to_recordset(CASE WHEN jsonb_typeof(spec->'marketWindows')='array'
        THEN spec->'marketWindows' ELSE '[]' END) w(opens text,closes text)
      WHERE w.opens ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' AND w.closes ~ '(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND as_of>=w.opens::timestamptz AND as_of<w.closes::timestamptz
    )),false)
$$;
