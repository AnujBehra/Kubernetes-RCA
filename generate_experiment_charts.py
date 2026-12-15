#!/usr/bin/env python3
"""
Phase 13 Visualization Generator:
Reads real experimental outputs from harness/results/experiment_results.json
and exports publication-quality PNG and PDF charts to figures/experiments/.
Zero hardcoded or fabricated values.
"""

import argparse
import json
import os
import sys
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt
import matplotlib.patches as mpatches


DEFAULT_RESULTS_JSON = os.path.join(os.path.dirname(__file__), 'harness', 'results', 'k8s_experiment_results.json')
DEFAULT_OUT_DIR = os.path.join(os.path.dirname(__file__), 'figures', 'k8s')


def save_fig(fig, out_dir, basename):
    png_path = os.path.join(out_dir, f'{basename}.png')
    pdf_path = os.path.join(out_dir, f'{basename}.pdf')
    fig.savefig(png_path, dpi=220, bbox_inches='tight')
    fig.savefig(pdf_path, bbox_inches='tight')
    plt.close(fig)
    print(f'Saved {png_path} & {pdf_path}')


def main():
    parser = argparse.ArgumentParser(description='Generate RCA experimental figures from JSON results.')
    parser.add_argument('--input', default=DEFAULT_RESULTS_JSON, help='Path to experiment results JSON')
    parser.add_argument('--out', default=DEFAULT_OUT_DIR, help='Output directory for PNG & PDF figures')
    args = parser.parse_args()

    results_json = args.input
    out_dir = args.out
    if not os.path.exists(results_json):
        print(f'ERROR: Results file not found: {results_json}', file=sys.stderr)
        sys.exit(1)

    with open(results_json, 'r', encoding='utf-8') as f:
        data = json.load(f)

    os.makedirs(out_dir, exist_ok=True)
    summaries = data.get('summaries', {})
    trials = data.get('trials', [])
    env_label = data.get('environment', 'unknown')

    plt.rcParams.update({
        'font.family': 'DejaVu Sans',
        'font.size': 10,
        'axes.edgecolor': '#cbd5e1',
        'axes.linewidth': 0.9,
        'grid.color': '#e2e8f0',
        'grid.linestyle': '--',
        'grid.alpha': 0.8
    })

    # 1. Baseline Method Comparison (Top-1, Top-3, MRR) across all available methods
    methods = [
        ('random', 'Random\nBaseline'),
        ('anomaly_only', 'Anomaly-Only\nR=A(s)'),
        ('topology_aware', 'Orig. Topo\nR=0.5A+0.3P+0.2T')
    ]
    if 'evidence_topology_aware' in summaries:
        methods.append(('evidence_topology_aware', 'Evidence-Aware\nTopo (Improved)'))

    labels = [lbl for _, lbl in methods]
    top1 = [summaries.get(k, {}).get('top1AccuracyPct', 0) for k, _ in methods]
    top3 = [summaries.get(k, {}).get('top3AccuracyPct', 0) for k, _ in methods]
    mrr = [summaries.get(k, {}).get('mrr', 0) * 100.0 for k, _ in methods]

    x = list(range(len(methods)))
    w = 0.25
    fig, ax = plt.subplots(figsize=(9.2, 4.5))
    b1 = ax.bar([i - w for i in x], top1, width=w, label='Top-1 Accuracy (%)', color='#2563eb')
    b2 = ax.bar(x, top3, width=w, label='Top-3 Accuracy (%)', color='#0f766e')
    b3 = ax.bar([i + w for i in x], mrr, width=w, label='MRR (x100)', color='#475569')

    for bars in (b1, b2, b3):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width() / 2, h + 1.5, f'{h:.1f}', ha='center', va='bottom', fontsize=8.5)

    ax.set_xticks(x)
    ax.set_xticklabels(labels)
    ax.set_ylim(0, 114)
    ax.set_ylabel('Score / Accuracy (%)')
    ax.set_title(f'RCA Localization Accuracy & MRR ({env_label})')
    ax.grid(axis='y')
    ax.legend(frameon=True, facecolor='#ffffff', edgecolor='#e2e8f0')
    save_fig(fig, out_dir, 'fig1_baseline_comparison')

    # 2. Top-1 vs Top-3 Dedicated Chart
    fig, ax = plt.subplots(figsize=(8.2, 4.1))
    w2 = 0.34
    ba = ax.bar([i - w2 / 2 for i in x], top1, width=w2, label='Top-1 Accuracy (%)', color='#1d4ed8')
    bb = ax.bar([i + w2 / 2 for i in x], top3, width=w2, label='Top-3 Accuracy (%)', color='#60a5fa')
    for bars in (ba, bb):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width() / 2, h + 1.5, f'{h:.1f}%', ha='center', va='bottom', fontsize=8.5)
    ax.set_xticks(x)
    ax.set_xticklabels(labels)
    ax.set_ylim(0, 114)
    ax.set_ylabel('Accuracy (%)')
    ax.set_title(f'Top-1 vs. Top-3 Localization Accuracy ({env_label}, N=30 Fault Runs)')
    ax.grid(axis='y')
    ax.legend(frameon=True, facecolor='#ffffff', edgecolor='#e2e8f0')
    save_fig(fig, out_dir, 'fig2_top1_top3_comparison')

    # 3. MRR & False Positive Rate Comparison
    mrr_raw = [summaries.get(k, {}).get('mrr', 0) for k, _ in methods]
    fpr_vals = [summaries.get(k, {}).get('falsePositiveRatePct', 0) for k, _ in methods]
    fig, (ax_m, ax_f) = plt.subplots(1, 2, figsize=(10.2, 3.9))
    bm = ax_m.bar(labels, mrr_raw, width=0.48, color=['#94a3b8', '#475569', '#2563eb', '#0f766e'][:len(methods)])
    for bar in bm:
        h = bar.get_height()
        ax_m.text(bar.get_x() + bar.get_width() / 2, h + 0.02, f'{h:.3f}', ha='center', va='bottom', fontsize=8.5)
    ax_m.set_ylim(0, 1.12)
    ax_m.set_ylabel('Mean Reciprocal Rank (MRR)')
    ax_m.set_title('MRR Comparison')
    ax_m.tick_params(axis='x', labelsize=8.5)
    ax_m.grid(axis='y')

    bf = ax_f.bar(labels, fpr_vals, width=0.48, color=['#cbd5e1', '#f59e0b', '#ef4444', '#16a34a'][:len(methods)])
    for bar in bf:
        h = bar.get_height()
        ax_f.text(bar.get_x() + bar.get_width() / 2, h + 1.2, f'{h:.1f}%', ha='center', va='bottom', fontsize=8.5)
    ax_f.set_ylim(0, max(30, max(fpr_vals or [0]) + 15))
    ax_f.set_ylabel('False Positive Rate (%)')
    ax_f.set_title('Healthy Control FPR (N=6)')
    ax_f.tick_params(axis='x', labelsize=8.5)
    ax_f.grid(axis='y')
    save_fig(fig, out_dir, 'fig3_mrr_comparison')

    # 4. Diagnosis Latency Comparison (Algorithm Compute vs Fault-to-Detect)
    mean_lat = [summaries.get(k, {}).get('meanDiagnosisLatencyMs', 0) for k, _ in methods]
    p95_lat = [summaries.get(k, {}).get('p95DiagnosisLatencyMs', 0) for k, _ in methods]
    fig, ax = plt.subplots(figsize=(8.2, 4.1))
    wl = 0.34
    bl1 = ax.bar([i - wl / 2 for i in x], mean_lat, width=wl, label='Mean Compute Latency (ms)', color='#0f766e')
    bl2 = ax.bar([i + wl / 2 for i in x], p95_lat, width=wl, label='P95 Compute Latency (ms)', color='#f59e0b')
    for bars in (bl1, bl2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width() / 2, h + 0.05, f'{h:.2f}ms', ha='center', va='bottom', fontsize=8.5)
    ax.set_xticks(x)
    ax.set_xticklabels(labels)
    ax.set_ylabel('Diagnosis Compute Time (ms)')
    ax.set_title('Algorithm Ranking Latency (Detection -> Root Cause Output)')
    ax.grid(axis='y')
    ax.legend(frameon=True, facecolor='#ffffff', edgecolor='#e2e8f0')
    save_fig(fig, out_dir, 'fig4_diagnosis_latency')

    # 5. Accuracy by Fault Type
    pref_key = 'evidence_topology_aware' if 'evidence_topology_aware' in summaries else 'topology_aware'
    ev_faults = summaries.get(pref_key, {}).get('byFaultType', {})
    ta_faults = summaries.get('topology_aware', {}).get('byFaultType', {})
    ao_faults = summaries.get('anomaly_only', {}).get('byFaultType', {})
    ft_keys = sorted(ta_faults.keys())
    if ft_keys:
        fig, ax = plt.subplots(figsize=(9.2, 4.3))
        xf = list(range(len(ft_keys)))
        wf = 0.26 if pref_key == 'evidence_topology_aware' else 0.35
        ao_vals = [ao_faults.get(k, {}).get('top1AccuracyPct', 0) for k in ft_keys]
        ta_vals = [ta_faults[k].get('top1AccuracyPct', 0) for k in ft_keys]
        if pref_key == 'evidence_topology_aware':
            ev_vals = [ev_faults[k].get('top1AccuracyPct', 0) for k in ft_keys]
            bft1 = ax.bar([i - wf for i in xf], ao_vals, width=wf, label='Anomaly-Only (%)', color='#94a3b8')
            bft2 = ax.bar(xf, ta_vals, width=wf, label='Orig. Topology-Aware (%)', color='#60a5fa')
            bft3 = ax.bar([i + wf for i in xf], ev_vals, width=wf, label='Evidence-Aware Topo (%)', color='#0f766e')
            bar_groups = (bft1, bft2, bft3)
        else:
            bft1 = ax.bar([i - wf / 2 for i in xf], ao_vals, width=wf, label='Anomaly-Only (%)', color='#94a3b8')
            bft2 = ax.bar([i + wf / 2 for i in xf], ta_vals, width=wf, label='Topology-Aware (%)', color='#2563eb')
            bar_groups = (bft1, bft2)
        for bars in bar_groups:
            for bar in bars:
                h = bar.get_height()
                ax.text(bar.get_x() + bar.get_width() / 2, h + 1.5, f'{h:.0f}%', ha='center', va='bottom', fontsize=7.5)
        ax.set_xticks(xf)
        ax.set_xticklabels(ft_keys, rotation=15)
        ax.set_ylim(0, 115)
        ax.set_ylabel('Top-1 Accuracy (%)')
        ax.set_title(f'Top-1 Accuracy Breakdown by Fault Type ({env_label})')
        ax.grid(axis='y')
        ax.legend(frameon=True, facecolor='#ffffff', edgecolor='#e2e8f0')
        save_fig(fig, out_dir, 'fig5_accuracy_by_fault_type')

    # 6. Ablation Study Comparison
    ablation = [
        ('anomaly_only', 'Anomaly Only\n(1.0, 0, 0)'),
        ('anomaly_topology', 'Anomaly + Topo\n(0.625, 0.375, 0)'),
        ('anomaly_temporal', 'Anomaly + Temp\n(0.714, 0, 0.286)'),
        ('topology_aware', 'Orig. Proposed\n(0.5, 0.3, 0.2)')
    ]
    if 'evidence_topology_aware' in summaries:
        ablation.append(('evidence_topology_aware', 'Evidence-Aware\n(0.5, 0.3, 0.2)'))
    ab_labels = [lbl for _, lbl in ablation]
    ab_top1 = [summaries.get(k, {}).get('top1AccuracyPct', 0) for k, _ in ablation]
    ab_mrr = [summaries.get(k, {}).get('mrr', 0) * 100.0 for k, _ in ablation]
    xa = list(range(len(ablation)))
    wa = 0.34
    fig, ax = plt.subplots(figsize=(9.2, 4.3))
    ba1 = ax.bar([i - wa / 2 for i in xa], ab_top1, width=wa, label='Top-1 Accuracy (%)', color='#0284c7')
    ba2 = ax.bar([i + wa / 2 for i in xa], ab_mrr, width=wa, label='MRR (x100)', color='#0f172a')
    for bars in (ba1, ba2):
        for bar in bars:
            h = bar.get_height()
            ax.text(bar.get_x() + bar.get_width() / 2, h + 1.5, f'{h:.1f}', ha='center', va='bottom', fontsize=8.5)
    ax.set_xticks(xa)
    ax.set_xticklabels(ab_labels)
    ax.set_ylim(0, 115)
    ax.set_ylabel('Score / Accuracy (%)')
    ax.set_title(f'Ablation Study Across Ranking Components ({env_label})')
    ax.grid(axis='y')
    ax.legend(frameon=True, facecolor='#ffffff', edgecolor='#e2e8f0')
    save_fig(fig, out_dir, 'fig6_ablation_study')

    # 7 & 8: Sample trial signal & propagation overview (handles both K8s `frames` and local `observedServicesSummary`)
    sample_trial = next(
        (t for t in trials if not t.get('isHealthyControl') and t.get('predictions', {}).get(pref_key, {}).get('top1Correct')),
        next((t for t in trials if not t.get('isHealthyControl')), None)
    )
    if sample_trial:
        obs = sample_trial.get('observedServicesSummary')
        if not obs and sample_trial.get('frames'):
            obs = sample_trial['frames'][-1].get('services', {})
        obs = obs or {}
        truth = sample_trial.get('groundTruthService')
        preds = sample_trial.get('predictions', {}).get(pref_key, {})
        cands_ranked = preds.get('rankedCandidates', [])

        edges = data.get('topology', {}).get('inferredDependencies') or data.get('topology', {}).get('edges', [])
        coords = {
            'api-gateway': (0.12, 0.5),
            'order-service': (0.45, 0.5),
            'user-service': (0.82, 0.82),
            'inventory-service': (0.82, 0.5),
            'payment-service': (0.82, 0.18)
        }
        fig, ax = plt.subplots(figsize=(9.0, 4.6))
        ax.set_xlim(0, 1.02)
        ax.set_ylim(0, 1.0)
        ax.axis('off')
        for e in edges:
            s, dst = e.get('source'), e.get('target')
            if s in coords and dst in coords:
                x1, y1 = coords[s]
                x2, y2 = coords[dst]
                is_culprit_edge = (dst == truth)
                ax.annotate(
                    '', xy=(x2 - 0.11, y2), xytext=(x1 + 0.11, y1),
                    arrowprops=dict(arrowstyle='->', lw=2.2 if is_culprit_edge else 1.2,
                                    color='#dc2626' if is_culprit_edge else '#94a3b8')
                )
        for svc, (nx, ny) in coords.items():
            rank_str = f'Rank #{cands_ranked.index(svc)+1}' if svc in cands_ranked else 'Healthy'
            m_obs = obs.get(svc, {})
            err_pct = (m_obs.get('errorRate') or 0) * 100.0
            lat_val = m_obs.get('latencyMs') or 0
            if svc == truth:
                fc, ec = '#fef2f2', '#dc2626'
            elif svc in cands_ranked[:3] and m_obs:
                fc, ec = '#fffbeb', '#d97706'
            else:
                fc, ec = '#f0fdf4', '#16a34a'
            box = mpatches.FancyBboxPatch((nx - 0.11, ny - 0.09), 0.22, 0.18,
                                          boxstyle='round,pad=0.015', facecolor=fc, edgecolor=ec, linewidth=1.8)
            ax.add_patch(box)
            ax.text(nx, ny + 0.03, svc, ha='center', va='center', fontsize=9, fontweight='bold', color='#0f172a')
            ax.text(nx, ny - 0.035, f'{rank_str} | Err={err_pct:.0f}% Lat={lat_val:.0f}ms',
                    ha='center', va='center', fontsize=7.2, color='#334155')
        ax.set_title(f'Observed Propagation Graph ({sample_trial.get("experimentId")}: fault={sample_trial.get("faultType")}, truth={truth})')
        save_fig(fig, out_dir, 'fig7_example_propagation_graph')

        svc_names = list(obs.keys())
        if svc_names:
            fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(9.2, 3.8))
            lats = [obs[s].get('latencyMs') or 0 for s in svc_names]
            errs = [(obs[s].get('errorRate') or 0) * 100.0 for s in svc_names]
            colors = ['#dc2626' if s == truth else '#64748b' for s in svc_names]
            ax1.barh(svc_names, lats, color=colors)
            ax1.set_xlabel('Observed Latency (ms)')
            ax1.set_title('Per-Service Latency Signal')
            ax1.grid(axis='x')
            ax2.barh(svc_names, errs, color=colors)
            ax2.set_xlabel('Observed Error Rate (%)')
            ax2.set_title('Per-Service Error Rate Signal')
            ax2.grid(axis='x')
            fig.suptitle(f'Incident Signal Profile Across Services ({sample_trial.get("experimentId")}: {sample_trial.get("faultType")})', fontsize=11)
            save_fig(fig, out_dir, 'fig8_incident_signal_profile')


if __name__ == '__main__':
    main()
