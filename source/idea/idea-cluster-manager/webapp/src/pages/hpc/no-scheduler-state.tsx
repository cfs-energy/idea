import React from 'react';
import {Alert, Button, Container, SpaceBetween} from '../../ui';

export interface NoSchedulerStateProps {
    onGoHome: () => void;
}

/**
 * Shown on Jobs routes when a person visits directly by URL on a cluster where
 * the HPC scheduler module is not deployed.
 */
export function NoSchedulerState({onGoHome}: NoSchedulerStateProps) {
    return (
        <Container>
            <SpaceBetween size="m">
                <Alert type="info" header="Jobs are not set up on this cluster">
                    The HPC scheduler is not deployed here. Ask your cluster administrator if you need to run batch jobs.
                </Alert>
                <div>
                    <Button variant="normal" onClick={onGoHome}>
                        Go to Home
                    </Button>
                </div>
            </SpaceBetween>
        </Container>
    );
}
