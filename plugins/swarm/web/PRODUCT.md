# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
One operator who runs many AI agents at once across several projects. They follow the dashboard mostly from a phone and also use it on a desktop.

## Product Purpose
Shows what swarm runs are doing. In the operator's order (2026-12-24), it answers:

1. Is my run OK? What is running, whether it is moving or stuck, and roughly when it ends.
2. What have I got left? Allowance per provider and when it resets.
3. What came back, and what did we send? "What came back / prompt investigation (sometimes we send the wrong thing)".
4. Which model is worth it? Scores and cost by model.

All four stay in the product.

## Capabilities and Constraints
- Angular 22, served by the swarm program; live updates over `/events`.
- The data and its logic stay as they are: "I would minimise logic changes and push forward design changes".
- The code should be idiomatic Angular: "we have wedged an old dashboard into angular front end".
- "nobody wants disclaimer text". The report button stays present.

## Product Principles
- "it's the layout that is actually important, not the stylesheet".
- An earlier rebuild was rejected because it broke the run tree and rails, felt cramped with fewer but larger items, was misaligned, and used placeholder icons.
