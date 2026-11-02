/* Collect raw, calibrated glove input for this attempt and show its index at victory. */
(function () {
    'use strict';
    window.addEventListener('load', function () {
        const panel = document.getElementById('motion-result');
        if (!panel) return;
        const cards = document.getElementById('motion-result-cards');
        const message = document.getElementById('motion-result-message');
        const collector = new window.RehaPianoMotionScore.Collector();
        let generation = 0;
        // Catch loading errors here so a failed fetch cannot become an unhandled
        // rejection while the player is still solving the puzzle.
        const modelReady = fetch('motionWeights.json', { cache: 'no-cache' })
            .then(response => {
                if (!response.ok) throw new Error('Motion weights unavailable');
                return response.json();
            }).then(window.RehaPianoMotionScore.validateModel)
            .then(model => ({ model }), error => ({ error }));

        function clear() {
            generation++;
            collector.reset();
            panel.hidden = true;
            panel.setAttribute('aria-busy', 'false');
            cards.textContent = '';
            message.textContent = '';
        }

        function addCard(result) {
            const card = document.createElement('div');
            card.className = 'motion-score-card';
            const hand = document.createElement('p');
            hand.className = 'motion-score-hand';
            hand.textContent = result.hand === 'left' ? 'Left hand' : 'Right hand';
            const value = document.createElement('p');
            value.className = 'motion-score-value';
            const details = document.createElement('p');
            if (result.status === 'scored') {
                value.textContent = result.score.toFixed(1) + ' / 100';
                details.textContent = result.episodes + ' recorded movements assessed.';
            } else {
                value.textContent = 'Not enough data';
                details.textContent = result.episodes + ' usable movements recorded; at least ' + result.requiredEpisodes +
                    ' are needed. Try longer glove movements and check the connection.';
            }
            card.appendChild(hand); card.appendChild(value); card.appendChild(details);
            if (result.status === 'scored' && (result.outsideTrainingDifficulty || result.outsideTrainingRange || result.fewerEpisodesThanTraining)) {
                const note = document.createElement('p');
                note.className = 'motion-score-note';
                note.textContent = result.outsideTrainingDifficulty ? 'This difficulty was not included in calibration.' :
                    'This attempt differs from the calibration recordings. Treat the score as approximate.';
                card.appendChild(note);
            }
            cards.appendChild(card);
        }

        window.addEventListener('tangram-reset', clear);
        window.addEventListener('tangram-start', () => { clear(); collector.start(); });
        window.addEventListener('tangram-motion-sample', event => collector.add(event.detail));
        window.addEventListener('tangram-motion-break', () => collector.interrupt());
        window.addEventListener('tangram-complete', async event => {
            const current = generation;
            const tracks = collector.finish();
            panel.hidden = false;
            cards.textContent = '';
            panel.setAttribute('aria-busy', 'true');
            message.textContent = 'Calculating movement score…';
            const loaded = await modelReady;
            if (current !== generation) return;
            let results = [];
            try {
                if (!tracks.length) message.textContent = 'No glove movements were recorded. Play with a connected, calibrated glove to get a movement score.';
                else if (loaded.error) message.textContent = 'Movement score is unavailable. Reload the page before your next attempt.';
                else {
                    results = window.RehaPianoMotionScore.scoreTracks(tracks, loaded.model, event.detail && event.detail.difficulty);
                    results.forEach(addCard);
                    message.textContent = results.some(result => result.status === 'scored') ?
                        'Experimental score: higher means closer to your usual movements in the calibration recordings.' :
                        'This attempt did not contain enough usable glove movements to estimate a score.';
                }
            } catch (error) {
                console.warn('Movement score:', error);
                message.textContent = 'The recorded movements could not be assessed. Check the glove connection and try again.';
            }
            panel.setAttribute('aria-busy', 'false');
            if (panel.scrollIntoView) panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            window.dispatchEvent(new CustomEvent('motion-score-ready', { detail: { results } }));
        });
        clear();
    });
})();
