// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { TimeseriesAggregateItems } from './timeseries-aggregate.ts';
import { TimeseriesConnectionScopeItems } from './timeseries-connection-scope.ts';

defineLiteral(TimeseriesAggregateItems, 'leyyo.timeseries.TimeseriesAggregate');
defineLiteral(TimeseriesConnectionScopeItems, 'leyyo.timeseries.TimeseriesConnectionScope');
