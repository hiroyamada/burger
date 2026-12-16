# Recorded sessions: draft per-phrase checkpoints (tune split)

DRAFT, written by Claude from the transcripts; please skim and correct. Each line: phrase (one Soniox final segment) -> expected cart right after that phrase.
`(unchanged)` = cart stays as before. `[AMBIGUOUS]` = the phrase contains something that should be flagged/asked, nothing guessed.

## 2026-12-11T10-47-57-824Z
Utterance: Hi, could I get 1 cheeseburger, 1 double cheeseburger? 2 bacon. Cheeseburgers, and 1 medium coke?

1. `Hi, could I get 1 cheeseburger, 1 double cheeseburger?` -> cheeseburger x1, double_cheese x1
2. `2 bacon.` -> (unchanged)
3. `Cheeseburgers, and 1 medium coke?` -> cheeseburger x1, double_cheese x1, bacon_cheese x2, cola_m x1

## 2026-12-11T10-49-31-413Z
Utterance: Hi, could I get a cheeseburger, a medium coke. And small fries? Actually, let's make the cheeseburger a bacon burger. And could I also make the medium cola a large cola? And I actually want 3 of the large cola, please. And, uh, 2 more fries.

Note: label: "2 more fries" = 2 more of the small fries already ordered

1. `Hi, could I get a cheeseburger, a medium coke.` -> cheeseburger x1, cola_m x1
2. `And small fries?` -> cheeseburger x1, cola_m x1, fries_s x1
3. `Actually, let's make the cheeseburger a bacon burger.` -> bacon_cheese x1, cola_m x1, fries_s x1
4. `And could I also make the medium cola a large cola?` -> bacon_cheese x1, cola_l x1, fries_s x1
5. `And I actually want 3 of the large cola, please.` -> bacon_cheese x1, cola_l x3, fries_s x1
6. `And, uh, 2 more fries.` -> bacon_cheese x1, cola_l x3, fries_s x3

## 2026-12-11T10-49-58-240Z
Utterance: 2 cheeseburgers, 2 double cheeseburgers, 2 bacon cheeseburgers.

1. `2 cheeseburgers, 2 double cheeseburgers, 2 bacon cheeseburgers.` -> cheeseburger x2, double_cheese x2, bacon_cheese x2

## 2026-12-11T10-51-58-086Z
Utterance: Can I get 6 six piece nuggets, 2 ten piece. Nuggets, and 3. Three piece nuggets? I meant 3 three piece tenders.

1. `Can I get 6 six piece nuggets, 2 ten piece.` -> nuggets_6 x6
2. `Nuggets, and 3.` -> nuggets_6 x6, nuggets_10 x2
3. `Three piece nuggets?` -> (unchanged)
4. `I meant 3 three piece tenders.` -> nuggets_6 x6, nuggets_10 x2, tenders_3 x3

## 2026-12-11T10-52-21-911Z
Utterance: Okay, fries. Onion rings. And a Coke.

1. `Okay, fries.` -> fries_m x1
2. `Onion rings.` -> fries_m x1, onion_rings_m x1
3. `And a Coke.` -> fries_m x1, onion_rings_m x1, cola_m x1

## 2026-12-11T10-53-42-695Z
Utterance: Could I get a cheeseburger? A Coke Zero. And a chicken teriyaki?

1. `Could I get a cheeseburger? A Coke Zero.` -> cheeseburger x1
2. `And a chicken teriyaki?` -> (unchanged)

## 2026-12-11T10-54-37-285Z
Utterance: Hi, uh, could I get, um, uh... Let's see, uh. A bacon... um. Cheeseburger? And, um... A, uh, a kid's... Hmm. A kid's burger. And then a crispy. Hmm, hold on, uh, after. I don't want any. Of that. I actually just want a spicy chicken sandwich.

1. `Hi, uh, could I get, um, uh...` -> (empty)
2. `Let's see, uh.` -> (unchanged)
3. `A bacon... um.` -> (unchanged)
4. `Cheeseburger?` -> bacon_cheese x1
5. `And, um...` -> (unchanged)
6. `A, uh, a kid's...` -> (unchanged)
7. `Hmm.` -> (unchanged)
8. `A kid's burger.` -> bacon_cheese x1, kids_burger x1
9. `And then a crispy.` -> (unchanged)
10. `Hmm, hold on, uh, after.` -> (unchanged)
11. `I don't want any.` -> (unchanged)
12. `Of that.` -> (unchanged)
13. `I actually just want a spicy chicken sandwich.` -> spicy_chicken x1

## 2026-12-11T10-56-04-659Z
Utterance: 2 small fries, 3 medium large fries, 5 large fries. 6 small onion rings, 6 medium onion rings, 7 large onion rings, 5 side salads, 2 coleslaws.

Note: label: "3 medium large fries" is ambiguous -> flag, add nothing

1. `2 small fries, 3 medium large fries, 5 large fries.` -> fries_s x2, fries_l x5  [AMBIGUOUS]
2. `6 small onion rings, 6 medium onion rings, 7 large onion rings, 5 side salads, 2 coleslaws.` -> fries_s x2, fries_l x5, onion_rings_s x6, onion_rings_m x6, onion_rings_l x7, side_salad x5, coleslaw x2

## 2026-12-11T10-58-28-580Z
Utterance: Chocolate Shake, vanilla shake, strawberry shake, 2 of each.

1. `Chocolate Shake, vanilla shake, strawberry shake, 2 of each.` -> shake_chocolate x2, shake_vanilla x2, shake_strawberry x2

## 2026-12-11T10-59-57-199Z
Utterance: Let's do 5 cheeseburgers, 2 double cheese. Burgers, 1 bacon. Cheeseburger, make the. Cheeseburger a double cheeseburger, add. Mushroom swiss burger, a kids. Burger, and. Make the kids burger a mushroom swiss burger. And a diet coke. And an iced tea. And make the diet coke an iced tea.

Note: label: cheeseburger->double is ambiguous; flag (cheese 5) preferred, all-5 swap (double 7) accepted

1. `Let's do 5 cheeseburgers, 2 double cheese.` -> cheeseburger x5
2. `Burgers, 1 bacon.` -> cheeseburger x5, double_cheese x2
3. `Cheeseburger, make the.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1
4. `Cheeseburger a double cheeseburger, add.` -> (unchanged)  [AMBIGUOUS]
5. `Mushroom swiss burger, a kids.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1, mushroom_swiss x1
6. `Burger, and.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1, mushroom_swiss x1, kids_burger x1
7. `Make the kids burger a mushroom swiss burger.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1, mushroom_swiss x2
8. `And a diet coke.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1, mushroom_swiss x2, diet_cola_m x1
9. `And an iced tea.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1, mushroom_swiss x2, diet_cola_m x1, iced_tea_m x1
10. `And make the diet coke an iced tea.` -> cheeseburger x5, double_cheese x2, bacon_cheese x1, mushroom_swiss x2, iced_tea_m x2

Also accepted as final: double_cheese x7, bacon_cheese x1, mushroom_swiss x2, iced_tea_m x2

## 2026-12-11T11-05-06-938Z
Utterance: Could you give me a kids burger? Uh, garden veggie burger, uh. Small fries. And a medium coke. And then ma- make the fries large.

1. `Could you give me a kids burger?` -> kids_burger x1
2. `Uh, garden veggie burger, uh.` -> kids_burger x1, veggie_burger x1
3. `Small fries.` -> kids_burger x1, veggie_burger x1, fries_s x1
4. `And a medium coke.` -> kids_burger x1, veggie_burger x1, fries_s x1, cola_m x1
5. `And then ma- make the fries large.` -> kids_burger x1, veggie_burger x1, fries_l x1, cola_m x1

## 2026-12-11T11-05-55-514Z
Utterance: 2 Ember Classics? 1 order of the Smokehouse Burger. 2 jalapeno fire burgers. And 5 10-Piece Nuggets.

1. `2 Ember Classics?` -> ember_classic x2
2. `1 order of the Smokehouse Burger.` -> ember_classic x2, smokehouse x1
3. `2 jalapeno fire burgers.` -> ember_classic x2, smokehouse x1, jalapeno_fire x2
4. `And 5 10-Piece Nuggets.` -> ember_classic x2, smokehouse x1, jalapeno_fire x2, nuggets_10 x5

## 2026-12-11T11-07-01-945Z
Utterance: Um, Large Fries. Small Fries. Medium Fries. Coleslaw. Make all the fries large.

Note: label: make all the fries large -> Large x3

1. `Um, Large Fries.` -> fries_l x1
2. `Small Fries.` -> fries_l x1, fries_s x1
3. `Medium Fries.` -> fries_l x1, fries_s x1, fries_m x1
4. `Coleslaw.` -> fries_l x1, fries_s x1, fries_m x1, coleslaw x1
5. `Make all the fries large.` -> fries_l x3, coleslaw x1

## 2026-12-11T11-07-25-902Z
Utterance: Small fries, medium fries, large fries. Make the small fries large. Make the large fries medium. Make the medium fries small.

1. `Small fries, medium fries, large fries.` -> fries_s x1, fries_m x1, fries_l x1
2. `Make the small fries large.` -> fries_m x1, fries_l x2
3. `Make the large fries medium.` -> fries_m x3
4. `Make the medium fries small.` -> fries_s x3
