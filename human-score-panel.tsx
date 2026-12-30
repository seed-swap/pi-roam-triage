// Multi-label review: drag to save one score; completing the whole review is a separate action.

import { Button } from "@earendil-works/elanor-react";
import { useMessages } from "@earendil-works/pi-roam/v1/web";
import { type PointerEvent, useId, useRef, useState } from "react";
import type { HumanScores, LabelKey } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./triage.module.css";

/** Review gestures are available for every label, not just ones the models marked uncertain. */
const LABELS: readonly LabelKey[] = ["action", "question", "confirmation", "blocked", "waiting", "unfinished", "done"];

/** Ignore jitter of a normal tap before treating it as a drag. */
const DRAG_PX = 4;

/** Score isolated labels and finish only after at least one score has been saved. */
export function HumanScorePanel({
	scores,
	labelText,
	onScore,
	onFinish,
}: {
	readonly scores: HumanScores | undefined;
	readonly labelText: (key: LabelKey) => string;
	readonly onScore: (key: LabelKey, score: number) => Promise<void>;
	readonly onFinish: () => Promise<void>;
}) {
	const { t } = useMessages(messages);
	const [open, setOpen] = useState<LabelKey>();
	const [pending, setPending] = useState(false);
	const busy = useRef(false);

	// Do not let Finish overtake a score write or a second score race the same label.
	const save = async (write: () => Promise<void>) => {
		if (busy.current) return;
		busy.current = true;
		setPending(true);
		setOpen(undefined);
		try {
			await write();
		} finally {
			busy.current = false;
			setPending(false);
		}
	};

	return (
		<div className={styles.review} data-triage-review="">
			<p className={styles.meta}>{t("reviewPrompt")}</p>
			<div className={styles.actions}>
				{LABELS.map((label) => (
					<ScoreLabel
						key={label}
						name={labelText(label)}
						score={scores?.[label]}
						open={open === label}
						disabled={pending}
						onOpen={(next) => setOpen(next ? label : undefined)}
						onScore={(value) => void save(() => onScore(label, value))}
					/>
				))}
				<Button
					hierarchy="secondary"
					disabled={pending || !Object.values(scores ?? {}).some((score) => score !== undefined)}
					onClick={() => void save(onFinish)}
				>
					{t("finishReview")}
				</Button>
			</div>
		</div>
	);
}

/** One pointer gesture starting on the label, before and after the movement threshold. */
type Drag = { readonly pointerId: number; readonly y: number; readonly wasOpen: boolean; moved: boolean };

/** A label is both a tap target and the drag handle for its vertical slider. */
function ScoreLabel({
	name,
	score,
	open,
	disabled,
	onOpen,
	onScore,
}: {
	readonly name: string;
	readonly score: number | undefined;
	readonly open: boolean;
	readonly disabled: boolean;
	readonly onOpen: (open: boolean) => void;
	readonly onScore: (score: number) => void;
}) {
	const { t } = useMessages(messages);
	const id = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const focusSlider = useRef(false);
	const slider = useRef<HTMLInputElement>(null);
	const drag = useRef<Drag | undefined>(undefined);
	const [draft, setDraft] = useState(score ?? 0);

	// Capture the pointer on the label so release still commits after it moves onto or past the slider.
	const press = (event: PointerEvent<HTMLButtonElement>) => {
		if (event.button !== 0 || disabled) return;
		drag.current = { pointerId: event.pointerId, y: event.clientY, wasOpen: open, moved: false };
		event.currentTarget.setPointerCapture?.(event.pointerId);
		if (!open) setDraft(score ?? 0);
		onOpen(true);
	};
	const move = (event: PointerEvent<HTMLButtonElement>) => {
		const current = drag.current;
		if (current?.pointerId !== event.pointerId) return;
		current.moved ||= Math.abs(event.clientY - current.y) >= DRAG_PX;
		if (current.moved && slider.current) setDraft(scoreAt(event.clientY, slider.current));
	};
	const release = (event: PointerEvent<HTMLButtonElement>) => {
		const current = drag.current;
		if (current?.pointerId !== event.pointerId) return;
		drag.current = undefined;
		if (current.moved && slider.current) onScore(scoreAt(event.clientY, slider.current));
		else if (current.wasOpen) onOpen(false);
	};

	return (
		<div className={styles.scoreLabel}>
			<button
				type="button"
				className={styles.scoreTrigger}
				ref={trigger}
				aria-expanded={open}
				aria-controls={open ? id : undefined}
				disabled={disabled}
				onPointerDown={press}
				onPointerMove={move}
				onPointerUp={release}
				onLostPointerCapture={() => {
					drag.current = undefined;
				}}
				onPointerCancel={() => {
					drag.current = undefined;
					onOpen(false);
				}}
				onClick={(event) => {
					// Pointer presses already open it; a keyboard click opens it and puts focus inside.
					if (event.detail === 0) {
						setDraft(score ?? 0);
						if (slider.current) slider.current.focus();
						else focusSlider.current = true;
						onOpen(true);
					}
				}}
				onDoubleClick={() => onScore(0)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && open) {
						event.stopPropagation();
						onOpen(false);
					}
				}}
			>
				{name}
				{score === undefined ? "" : ` ${formatScore(score)}`}
			</button>
			{open ? (
				<div className={styles.scorePopover}>
					<output htmlFor={id}>{formatScore(draft)}</output>
					<input
						id={id}
						ref={(input) => {
							slider.current = input;
							if (input && focusSlider.current) {
								focusSlider.current = false;
								input.focus();
							}
						}}
						className={styles.scoreSlider}
						aria-label={t("scoreLabel", name)}
						aria-orientation="vertical"
						type="range"
						min={-1}
						max={1}
						step={0.01}
						value={draft}
						onChange={(event) => setDraft(event.currentTarget.valueAsNumber)}
						onPointerUp={(event) => onScore(event.currentTarget.valueAsNumber)}
						onKeyDown={(event) => {
							if (event.key === "Enter") {
								event.preventDefault();
								onScore(draft);
							}
							if (event.key === "Escape") {
								event.stopPropagation();
								onOpen(false);
								trigger.current?.focus();
							}
						}}
					/>
				</div>
			) : null}
		</div>
	);
}

/** Map the top to +1 and bottom to -1, even when the pointer leaves the track. */
function scoreAt(y: number, slider: HTMLInputElement): number {
	const { top, height } = slider.getBoundingClientRect();
	if (height <= 0) return slider.valueAsNumber;
	return Math.round(Math.max(-1, Math.min(1, 1 - (2 * (y - top)) / height)) * 100) / 100;
}

/** Keep zero distinct from a missing score, including in the closed label. */
function formatScore(score: number): string {
	return `${score > 0 ? "+" : ""}${score.toFixed(2)}`;
}
