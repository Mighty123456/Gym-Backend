const axios = require('axios');

const round1 = (n) => Math.round(n * 10) / 10;

const classifyBmi = (bmi) => {
  if (bmi < 18.5) return { label: 'Underweight', tier: 'underweight' };
  if (bmi < 23.0) return { label: 'Healthy (Optimal)', tier: 'healthy' };
  if (bmi < 25.0) return { label: 'Overweight Risk (Asian)', tier: 'caution' };
  if (bmi < 30.0) return { label: 'Overweight', tier: 'high' };
  return { label: 'Obese', tier: 'high' };
};

const activityFromMonthlyDays = (monthlyDays = 0) => {
  if (monthlyDays >= 20) return { multiplier: 1.72, label: 'Very Active (5–6x/wk)' };
  if (monthlyDays >= 12) return { multiplier: 1.55, label: 'Consistent (3–4x/wk)' };
  if (monthlyDays >= 5) return { multiplier: 1.4, label: 'Moderate (1–2x/wk)' };
  return { multiplier: 1.25, label: 'Light / Getting Started' };
};

/**
 * Pure body composition math shared across AI Coach & deterministic smart engine.
 */
const computeBodyAnalytics = ({
  weightKg,
  heightCm,
  age,
  gender = 'Male',
  waistCm,
  neckCm,
  hipCm,
  bodyFatPct,
  goal = 'maintain',
  monthlyDays = 0,
}) => {
  const w = Number(weightKg) > 0 ? Number(weightKg) : null;
  const h = Number(heightCm) >= 80 ? Number(heightCm) : null;
  const a = Number(age) >= 10 ? Number(age) : null;

  let bmi = null;
  let bmiCategory = null;
  let idealWeightRangeKg = null;
  if (w && h) {
    const hm = h / 100;
    bmi = round1(w / (hm * hm));
    bmiCategory = classifyBmi(bmi);
    idealWeightRangeKg = [round1(18.5 * hm * hm), round1(22.9 * hm * hm)];
  }

  let whtr = null;
  let whtrStatus = null;
  if (h && Number(waistCm) > 0) {
    whtr = Math.round((Number(waistCm) / h) * 100) / 100;
    whtrStatus = whtr < 0.5 ? 'Healthy (<0.50)' : whtr < 0.6 ? 'Borderline (0.50–0.59)' : 'High Central Risk (>=0.60)';
  }

  // Prefer user-entered body fat % if recorded; otherwise compute US Navy estimate
  let estimatedBodyFatPct = Number(bodyFatPct) > 0 ? round1(Number(bodyFatPct)) : null;
  let bodyFatSource = estimatedBodyFatPct ? 'logged' : null;
  if (estimatedBodyFatPct === null && h && Number(waistCm) > 0 && Number(neckCm) > 0) {
    const isFemale = String(gender).toLowerCase() === 'female';
    if (isFemale && Number(hipCm) > 0 && Number(waistCm) + Number(hipCm) - Number(neckCm) > 0) {
      const bf =
        495 /
          (1.29579 -
            0.35004 * Math.log10(Number(waistCm) + Number(hipCm) - Number(neckCm)) +
            0.221 * Math.log10(h)) -
        450;
      if (Number.isFinite(bf) && bf >= 4 && bf <= 65) {
        estimatedBodyFatPct = round1(bf);
        bodyFatSource = 'navy';
      }
    } else if (!isFemale && Number(waistCm) - Number(neckCm) > 0) {
      const bf =
        495 /
          (1.0324 -
            0.19077 * Math.log10(Number(waistCm) - Number(neckCm)) +
            0.15456 * Math.log10(h)) -
        450;
      if (Number.isFinite(bf) && bf >= 3 && bf <= 60) {
        estimatedBodyFatPct = round1(bf);
        bodyFatSource = 'navy';
      }
    }
  }

  let leanMassKg = null;
  if (w && estimatedBodyFatPct !== null) {
    leanMassKg = round1(w * (1 - estimatedBodyFatPct / 100));
  }

  let bmr = null;
  let tdee = null;
  let targetCalories = null;
  const activity = activityFromMonthlyDays(monthlyDays);
  if (w && h && a) {
    const gOffset = String(gender).toLowerCase() === 'female' ? -161 : String(gender).toLowerCase() === 'other' ? -78 : 5;
    bmr = Math.round(10 * w + 6.25 * h - 5 * a + gOffset);
    tdee = Math.round(bmr * activity.multiplier);
    if (goal === 'fat_loss') targetCalories = Math.max(Math.round(bmr * 0.9), 1200, tdee - 450);
    else if (goal === 'muscle_gain') targetCalories = tdee + 280;
    else targetCalories = tdee;
  }

  const proteinFactor = goal === 'muscle_gain' ? 2.0 : goal === 'fat_loss' ? 1.9 : 1.5;
  const proteinGrams = w ? Math.max(50, Math.min(240, Math.round(w * proteinFactor))) : 80;
  const waterGlasses = w ? Math.max(8, Math.min(16, Math.round((w * 35) / 250))) : 8;

  return {
    bmi,
    bmiCategory,
    idealWeightRangeKg,
    whtr,
    whtrStatus,
    estimatedBodyFatPct,
    bodyFatSource,
    leanMassKg,
    bmr,
    tdee,
    targetCalories,
    activity,
    proteinGrams,
    waterGlasses,
  };
};

const buildAttendanceSummary = (datesDesc = [], todayIst) => {
  const uniqueDates = Array.from(new Set(datesDesc.filter(Boolean))).sort().reverse();
  const lastVisitDate = uniqueDates[0] || null;
  let daysSinceLastVisit = null;
  if (lastVisitDate) {
    const todayMs = Date.parse(`${todayIst}T00:00:00Z`);
    const lastMs = Date.parse(`${lastVisitDate}T00:00:00Z`);
    if (Number.isFinite(todayMs) && Number.isFinite(lastMs)) {
      daysSinceLastVisit = Math.max(0, Math.round((todayMs - lastMs) / 86400000));
    }
  }

  const cutoff7 = new Date(Date.parse(`${todayIst}T00:00:00Z`) - 6 * 86400000).toISOString().slice(0, 10);
  const cutoff30 = new Date(Date.parse(`${todayIst}T00:00:00Z`) - 29 * 86400000).toISOString().slice(0, 10);
  const visitsLast7d = uniqueDates.filter((d) => d >= cutoff7).length;
  const visitsLast30d = uniqueDates.filter((d) => d >= cutoff30).length;

  return {
    lastVisitDate,
    daysSinceLastVisit,
    visitsLast7d,
    visitsLast30d,
    isComebackNeeded: daysSinceLastVisit !== null && daysSinceLastVisit >= 5,
  };
};

const buildDeterministicCoach = ({ member, metrics, analytics, attendance, goalLabel, question }) => {
  const latest = metrics[0] || null;
  const oldest = metrics.length >= 2 ? metrics[metrics.length - 1] : null;
  const weightDelta =
    latest?.weightKg != null && oldest?.weightKg != null ? round1(latest.weightKg - oldest.weightKg) : null;
  const waistDelta =
    latest?.waistCm != null && oldest?.waistCm != null ? round1(latest.waistCm - oldest.waistCm) : null;

  let headline = `${attendance.visitsLast30d} gym sessions logged in the last 30 days`;
  if (attendance.isComebackNeeded) {
    headline = `Welcome back! Smart ${attendance.daysSinceLastVisit}-day comeback plan ready`;
  } else if (weightDelta !== null && Math.abs(weightDelta) >= 0.3) {
    headline =
      weightDelta < 0
        ? `Down ${Math.abs(weightDelta)} kg with ${attendance.visitsLast30d} sessions this month`
        : `Up ${weightDelta} kg with ${attendance.visitsLast30d} sessions this month`;
  }

  const summaryParts = [];
  if (analytics.bmi !== null) {
    summaryParts.push(
      `Your BMI is ${analytics.bmi} (${analytics.bmiCategory?.label || 'Recorded'})${
        analytics.whtr !== null ? ` and Waist-to-Height is ${analytics.whtr} (${analytics.whtrStatus})` : ''
      }.`
    );
  } else {
    summaryParts.push('Add your height and latest weight in the Body Analyzer above to unlock exact BMI, BMR, and calorie targets.');
  }

  if (weightDelta !== null && waistDelta !== null) {
    if (waistDelta < 0 && weightDelta >= -0.3) {
      summaryParts.push(`Great body recomposition signal: waist dropped ${Math.abs(waistDelta)} cm while weight stayed steady.`);
    } else {
      summaryParts.push(
        `Measured trend: weight ${weightDelta > 0 ? `+${weightDelta}` : weightDelta} kg, waist ${waistDelta > 0 ? `+${waistDelta}` : waistDelta} cm.`
      );
    }
  }

  const comebackWorkout = attendance.isComebackNeeded
    ? `Since it's been ${attendance.daysSinceLastVisit} days since your last punch, run a 35-minute full-body reboot today (2 light sets each: goblet squats, push-ups/chest press, lat pulldown, plank — stop 3 reps before failure) to avoid soreness.`
    : null;

  const calText = analytics.targetCalories ? `around ${analytics.targetCalories} kcal/day` : 'balanced home-cooked portions';
  const nutritionTip = `For ${goalLabel}, aim for ${calText} with ${analytics.proteinGrams}g protein daily (pair 2 meals with paneer/soya chunks/curd/eggs + dal, or 1 scoop whey post-workout) and ${analytics.waterGlasses} glasses of water.`;

  const actionSteps = [
    attendance.isComebackNeeded
      ? 'Start at 70% weight today + 8 mins warm-up before heavy compounds.'
      : `Keep hitting ${attendance.visitsLast30d >= 12 ? 'your 3–4+ weekly gym rhythm' : 'at least 3 check-ins per week'} to lock in metabolic adaptation.`,
    `Hit ${analytics.proteinGrams}g protein daily and mark it in Home -> Today's Habits.`,
    latest?.waistCm != null
      ? 'Re-log morning weight & waist once every 7–14 days for accurate trend tracking.'
      : 'Measure your waist once in the morning and log it to unlock Waist-to-Height health tracking.',
  ];

  if (question && String(question).trim()) {
    const q = String(question).trim();
    const ql = q.toLowerCase();
    const kcal = analytics.targetCalories ? `${analytics.targetCalories} kcal/day` : 'balanced home-cooked portions';
    let replySummary = '';

    if (/(chest|push|tricep|shoulder)/.test(ql)) {
      replySummary = [
        '**Push Focus (Chest, Shoulders & Triceps)**',
        '- Flat Barbell or Dumbbell Bench Press: 3 sets x 8–10 reps (90s rest)',
        '- Incline Dumbbell Press: 3 sets x 10–12 reps',
        '- Seated Dumbbell Shoulder Press: 3 sets x 10 reps',
        '- Cable Lateral Raises: 3 sets x 12–15 reps',
        '- Rope Tricep Pushdowns: 3 sets x 12 reps',
        '',
        `**Nutrition Anchor (${goalLabel})**`,
        `- Aim for ${kcal} with ${analytics.proteinGrams}g protein daily (paneer, eggs, dal + rice/roti, or 1 scoop whey post-session).`,
      ].join('\n');
    } else if (/(back|pull|bicep)/.test(ql)) {
      replySummary = [
        '**Pull Focus (Back & Biceps)**',
        '- Lat Pulldown or Assisted Pull-Ups: 3 sets x 10 reps',
        '- Seated Cable Row or Bent-Over Dumbbell Row: 3 sets x 10–12 reps',
        '- Face Pulls (rear delts & posture): 3 sets x 15 reps',
        '- Alternating Dumbbell Bicep Curls: 3 sets x 10–12 reps',
        '- Hammer Curls: 2 sets x 12 reps',
        '',
        `**Recovery & Hydration**`,
        `- Stay hydrated (${analytics.waterGlasses} glasses water) and hit ${analytics.proteinGrams}g protein today.`,
      ].join('\n');
    } else if (/(leg|squat|glute|lower)/.test(ql)) {
      replySummary = [
        '**Lower Body Strength & Conditioning**',
        '- Goblet Squats or Leg Press: 3 sets x 10–12 reps',
        '- Romanian Deadlift (Dumbbells): 3 sets x 10 reps',
        '- Walking Lunges: 2 sets x 10 each leg',
        '- Lying or Seated Leg Curls: 3 sets x 12 reps',
        '- Standing Calf Raises: 3 sets x 15 reps',
        '',
        '**Warm-Up Note**',
        '- Start with 5 minutes brisk walk + hip mobility swings before your first working set.',
      ].join('\n');
    } else if (/(protein|veg|diet|meal|food|eat|fat|loss|gain|bulk|calor)/.test(ql)) {
      replySummary = [
        `**Daily ${goalLabel} Nutrition Plan**`,
        `- Calorie Target: ${kcal}`,
        `- Protein Target: ${analytics.proteinGrams}g / day`,
        `- Hydration: ${analytics.waterGlasses} glasses of water`,
        '',
        '**Easy Home & Gym-Friendly Protein Options**',
        '- Breakfast: Besan/moong chilla with curd OR 3 boiled eggs / omelette with toast',
        '- Lunch: 100–150g paneer bhurji OR soya chunks curry + dal + 2 rotis + salad',
        '- Evening / Post-Workout: Roasted chana + buttermilk OR 1 scoop whey in water/milk',
        '- Dinner: Light dal-khichdi, grilled paneer/chicken, and sauteed vegetables',
      ].join('\n');
    } else {
      replySummary = [
        `**Today's Structured Gym Plan (${goalLabel})**`,
        attendance.isComebackNeeded
          ? `- Since it has been ${attendance.daysSinceLastVisit} days since your last check-in, keep Effort around 7/10 (2–3 reps in reserve) to rebuild momentum cleanly.`
          : '- Warm up for 6–8 minutes, then focus on clean controlled tempo on your main lifts.',
        '- Goblet Squats or Leg Press: 3 sets x 10 reps',
        '- Bench Press or Machine Chest Press: 3 sets x 10 reps',
        '- Lat Pulldown or Seated Row: 3 sets x 10–12 reps',
        '- Overhead Dumbbell Press: 2 sets x 10 reps',
        '- Forearm Plank: 3 rounds x 30–45 seconds',
        '',
        '**Daily Targets**',
        `- Calories: ${kcal} | Protein: ${analytics.proteinGrams}g | Water: ${analytics.waterGlasses} glasses`,
      ].join('\n');
    }

    return {
      mode: 'smart-engine',
      headline: q.slice(0, 120),
      summary: replySummary,
      comebackWorkout: null,
      nutritionTip: '',
      actionSteps: [],
    };
  }

  return {
    mode: 'smart-engine',
    headline,
    summary: summaryParts.join(' '),
    comebackWorkout,
    nutritionTip,
    actionSteps,
  };
};

const parseGeminiJson = (rawText) => {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed.headline !== 'string' || typeof parsed.summary !== 'string') return null;
  return {
    mode: 'gemini',
    headline: parsed.headline.slice(0, 140),
    summary: parsed.summary.slice(0, 2200),
    comebackWorkout: typeof parsed.comebackWorkout === 'string' && parsed.comebackWorkout.trim()
      ? parsed.comebackWorkout.trim().slice(0, 500)
      : null,
    nutritionTip: typeof parsed.nutritionTip === 'string' ? parsed.nutritionTip.slice(0, 500) : '',
    actionSteps: Array.isArray(parsed.actionSteps)
      ? parsed.actionSteps.map((s) => String(s).trim()).filter(Boolean).slice(0, 6)
      : [],
  };
};

exports.computeBodyAnalytics = computeBodyAnalytics;
exports.buildAttendanceSummary = buildAttendanceSummary;

exports.generateMemberAiInsight = async ({ member, metrics, attendanceDates, activePlans, question, history = [], todayIst }) => {
  const latest = metrics[0] || {};
  const oldest = metrics.length >= 2 ? metrics[metrics.length - 1] : null;
  const goal = member.fitnessGoal || 'maintain';
  const goalLabel = goal === 'fat_loss' ? 'Fat Loss' : goal === 'muscle_gain' ? 'Muscle Gain' : 'Fitness & Maintenance';

  const attendance = buildAttendanceSummary(attendanceDates, todayIst);
  const analytics = computeBodyAnalytics({
    weightKg: latest.weightKg,
    heightCm: member.heightCm,
    age: member.age,
    gender: member.gender,
    waistCm: latest.waistCm,
    neckCm: latest.neckCm,
    hipCm: latest.hipCm,
    bodyFatPct: latest.bodyFatPct,
    goal,
    monthlyDays: attendance.visitsLast30d,
  });

  const apiKey = typeof process.env.GEMINI_API_KEY === 'string' ? process.env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    return {
      analytics,
      attendance,
      insight: buildDeterministicCoach({ member, metrics, analytics, attendance, goalLabel, question }),
    };
  }

  // Build anonymized telemetry context (no email/phone/address sent externally)
  const telemetry = {
    firstName: String(member.name || 'Member').split(' ')[0],
    gender: member.gender || 'Unspecified',
    age: member.age || null,
    heightCm: member.heightCm || null,
    goal: goalLabel,
    attendanceLast30d: attendance.visitsLast30d,
    attendanceLast7d: attendance.visitsLast7d,
    daysSinceLastVisit: attendance.daysSinceLastVisit,
    isComebackNeeded: attendance.isComebackNeeded,
    latestMetrics: latest.weightKg || latest.waistCm || latest.bodyFatPct
      ? {
          weightKg: latest.weightKg ?? null,
          waistCm: latest.waistCm ?? null,
          bodyFatPct: analytics.estimatedBodyFatPct,
          chestCm: latest.chestCm ?? null,
          armsCm: latest.armsCm ?? null,
        }
      : null,
    previousMetrics: oldest && oldest !== latest
      ? { weightKg: oldest.weightKg ?? null, waistCm: oldest.waistCm ?? null }
      : null,
    calculated: {
      bmi: analytics.bmi,
      bmiCategory: analytics.bmiCategory?.label || null,
      whtr: analytics.whtr,
      bmr: analytics.bmr,
      tdee: analytics.tdee,
      targetCalories: analytics.targetCalories,
      proteinGrams: analytics.proteinGrams,
      waterGlasses: analytics.waterGlasses,
    },
    assignedPlans: (activePlans || []).map((p) => ({ type: p.type, name: p.name, goal: p.goal })),
    memberQuestion: question ? String(question).trim().slice(0, 240) : null,
  };

  const hasQuestion = Boolean(question && String(question).trim());
  const recentTurns = Array.isArray(history)
    ? history
        .slice(-6)
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.text === 'string' && h.text.trim())
        .map((h) => `${h.role === 'assistant' ? 'Coach' : 'Member'}: ${h.text.trim().slice(0, 700)}`)
    : [];
  const prompt = [
    'You are an expert, practical Indian gym coach.',
    'Return strictly valid JSON (no markdown) with keys:',
    '{ "headline": string, "summary": string, "comebackWorkout": string|null, "nutritionTip": string, "actionSteps": string[] }',
    hasQuestion
      ? `IMPORTANT: The member specifically asked: "${String(question).trim().slice(0, 240)}". Give a complete, well-structured ChatGPT-style answer in "summary" using clean line breaks, **bold** headings, and "- " bullet points (e.g. **Routine / Breakdown**, **Sets & Reps**, **Form & Rest Tips**). Use their telemetry only as supporting context. Do NOT give a generic attendance recap.`
      : 'Analyze the member telemetry JSON below and give a personalized progress & attendance summary in "summary" (under 70 words).',
    '- Only set comebackWorkout when isComebackNeeded is true AND no specific question was asked; otherwise set null.',
    '- Give Indian/home-diet-friendly protein ideas inside nutritionTip (max 55 words).',
    '- Give 3–5 concise actionSteps.',
    `Telemetry: ${JSON.stringify(telemetry)}`,
  ].join('\n');

  const candidates = Array.from(
    new Set([process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(Boolean))
  );

  for (const model of candidates) {
    try {
      const resp = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          contents: [
            {
              parts: [
                {
                  text: hasQuestion
                    ? [
                        'You are an expert, friendly Indian gym & nutrition coach inside a mobile chat assistant.',
                        `Member profile: ${JSON.stringify(telemetry)}`,
                        ...(recentTurns.length ? [`Recent conversation:\n${recentTurns.join('\n')}`] : []),
                        `Member question: "${String(question).trim().slice(0, 240)}"`,
                        'Reply directly as the coach in a crisp ChatGPT-style layout using short **bold** section titles, numbered steps or "- " bullet points (exact exercises, sets/reps, rest, form cues, or Indian meals as relevant). Avoid repeating greetings or their raw profile stats back unless directly needed.',
                      ].join('\n\n')
                    : prompt,
                },
              ],
            },
          ],
          generationConfig: hasQuestion
            ? { temperature: 0.5, maxOutputTokens: 1200 }
            : {
                responseMimeType: 'application/json',
                temperature: 0.4,
                maxOutputTokens: 700,
              },
        },
        { timeout: 20000 }
      );

      const text = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (hasQuestion && text && text.trim()) {
        return {
          analytics,
          attendance,
          insight: {
            mode: 'gemini',
            headline: String(question).trim().slice(0, 120),
            summary: text.trim().slice(0, 3000),
            comebackWorkout: null,
            nutritionTip: '',
            actionSteps: [],
          },
        };
      }
      const parsed = parseGeminiJson(text);
      if (parsed) {
        return { analytics, attendance, insight: parsed };
      }
    } catch (err) {
      console.warn(`Gemini coach (${model}) fallback:`, err.message);
    }
  }

  return {
    analytics,
    attendance,
    insight: buildDeterministicCoach({ member, metrics, analytics, attendance, goalLabel, question }),
  };
};

const estimateMealDeterministic = (mealText = '', proteinTargetGrams = 90, storeSupplements = []) => {
  const t = String(mealText || '').toLowerCase();
  let calories = 320;
  let proteinGrams = 12;
  let carbsGrams = 42;
  let fatGrams = 10;

  const rules = [
    { kw: /paneer|tofu/, cal: 220, p: 16, c: 4, f: 16 },
    { kw: /chicken|fish|mutton/, cal: 210, p: 28, c: 0, f: 9 },
    { kw: /egg|anda|omelette/, cal: 150, p: 13, c: 1, f: 10 },
    { kw: /whey|scoop|shake/, cal: 125, p: 24, c: 3, f: 2 },
    { kw: /dal|rajma|chole|chana|sprout|moong/, cal: 160, p: 9, c: 26, f: 2 },
    { kw: /roti|chapati|paratha|bhakri/, cal: 180, p: 5, c: 34, f: 3 },
    { kw: /rice|chawal|pulao|khichdi/, cal: 210, p: 4, c: 44, f: 2 },
    { kw: /dahi|curd|yogurt|chaas|lassi|milk|doodh/, cal: 110, p: 6, c: 8, f: 5 },
    { kw: /chilla|besan|oats|dalia|poha|upma|idli|dosa/, cal: 220, p: 9, c: 36, f: 5 },
    { kw: /soya|soy/, cal: 170, p: 25, c: 14, f: 1 },
  ];

  let matched = false;
  for (const r of rules) {
    if (r.kw.test(t)) {
      if (!matched) {
        calories = 0; proteinGrams = 0; carbsGrams = 0; fatGrams = 0;
        matched = true;
      }
      calories += r.cal;
      proteinGrams += r.p;
      carbsGrams += r.c;
      fatGrams += r.f;
    }
  }

  const topSupp = storeSupplements[0]?.name || null;
  const isHighProtein = proteinGrams >= Math.round(proteinTargetGrams * 0.28);
  return {
    mode: 'smart-engine',
    mealName: mealText ? String(mealText).trim().slice(0, 60) : 'Home Meal',
    calories,
    proteinGrams,
    carbsGrams,
    fatGrams,
    verdict: isHighProtein ? 'Solid Protein Meal' : 'Moderate / Low Protein',
    proteinTip: isHighProtein
      ? `Good protein hit (~${proteinGrams}g) toward your ${proteinTargetGrams}g daily target.`
      : `Add 100g paneer, 2 boiled eggs, soya chunks, or 1 scoop whey to boost protein toward ${proteinTargetGrams}g/day.`,
    suggestedSupplement: !isHighProtein ? topSupp : null,
  };
};

exports.analyzeMealWithAi = async ({
  mealText,
  imageBuffer,
  imageMimeType,
  proteinTargetGrams = 90,
  goal = 'maintain',
  storeSupplements = [],
}) => {
  const apiKey = typeof process.env.GEMINI_API_KEY === 'string' ? process.env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    return estimateMealDeterministic(mealText, proteinTargetGrams, storeSupplements);
  }

  const suppNames = storeSupplements.map((s) => s.name).filter(Boolean).slice(0, 5);
  const prompt = [
    'You are an Indian nutrition & gym diet expert.',
    'Estimate macros for the meal described and/or shown in the image.',
    'Return strictly valid JSON (no markdown) with keys:',
    '{ "mealName": string, "calories": number, "proteinGrams": number, "carbsGrams": number, "fatGrams": number, "verdict": string, "proteinTip": string, "suggestedSupplement": string|null }',
    `Member daily protein target: ${proteinTargetGrams}g. Goal: ${goal}.`,
    suppNames.length ? `Gym store supplements available: ${suppNames.join(', ')}. Only set suggestedSupplement to one of these exact names if protein is low; otherwise null.` : 'Set suggestedSupplement to null.',
    mealText ? `Meal description: "${String(mealText).trim().slice(0, 240)}"` : 'Analyze the meal in the attached image.',
  ].join('\n');

  const parts = [{ text: prompt }];
  if (imageBuffer && imageMimeType) {
    parts.push({
      inlineData: {
        mimeType: imageMimeType,
        data: imageBuffer.toString('base64'),
      },
    });
  }

  const candidates = Array.from(
    new Set([process.env.GEMINI_MODEL, 'gemini-flash-latest', 'gemini-flash-lite-latest'].filter(Boolean))
  );

  for (const model of candidates) {
    try {
      const resp = await axios.post(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          contents: [{ parts }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.3,
            maxOutputTokens: 400,
          },
        },
        { timeout: 14000 }
      );
      const raw = resp.data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (raw) {
        const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const p = JSON.parse(cleaned);
        if (p && typeof p.mealName === 'string' && Number.isFinite(Number(p.calories))) {
          return {
            mode: 'gemini',
            mealName: p.mealName.slice(0, 80),
            calories: Math.max(0, Math.round(Number(p.calories))),
            proteinGrams: Math.max(0, Math.round(Number(p.proteinGrams) || 0)),
            carbsGrams: Math.max(0, Math.round(Number(p.carbsGrams) || 0)),
            fatGrams: Math.max(0, Math.round(Number(p.fatGrams) || 0)),
            verdict: String(p.verdict || 'Analyzed').slice(0, 60),
            proteinTip: String(p.proteinTip || '').slice(0, 260),
            suggestedSupplement: typeof p.suggestedSupplement === 'string' && p.suggestedSupplement.trim()
              ? p.suggestedSupplement.trim().slice(0, 80)
              : null,
          };
        }
      }
    } catch (err) {
      console.warn(`Gemini meal scan (${model}) fallback:`, err.message);
    }
  }

  return estimateMealDeterministic(mealText, proteinTargetGrams, storeSupplements);
};
