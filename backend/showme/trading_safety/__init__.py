"""Pre-trade safety for real-money order flow.

Modules:
  store      atomic JSON files under ``$app_home/trading_safety``
  limits     user-set pre-trade risk limits (all OFF until set)
  gate       pure risk evaluation with precise rejection reasons
  queue      semi-automatic approval queue for bot / agent / workflow orders
  events     append-only log of safety decisions
  latency    per-order stage timings (in memory, broker round-trip stats)
  guard      the single order-submission funnel used by routes and bots
  killswitch stop bots, reject queue, cancel orders, optional flatten
"""
